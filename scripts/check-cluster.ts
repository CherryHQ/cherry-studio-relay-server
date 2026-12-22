import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'

import {
  type ClientControl,
  encodeFrame,
  parseServerControl,
  type ServerControl,
} from '@cherrystudio/relay-protocol'

/** Runs three containers behind one DNS name, as a headless Service does, and checks that sockets
 * landing on different replicas meet, that a crashed owner is noticed, and that SIGTERM drains. */
const image = process.argv[2] ?? 'cherry-relay:check'
const prefix = `cherry-relay-cluster-${process.pid}`
const alias = 'relay-peers'

async function docker(...args: string[]) {
  const child = Bun.spawn(['docker', ...args], { stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  assert.equal(code, 0, `docker ${args[0]} failed: ${stderr}`)
  return stdout.trim()
}

async function until(what: string, ms: number, check: () => boolean | Promise<boolean>) {
  const deadline = performance.now() + ms
  while (!(await check())) {
    assert(performance.now() < deadline, `Timed out: ${what}`)
    await Bun.sleep(50)
  }
}

class Peer {
  readonly socket: WebSocket
  readonly inbox: (string | Uint8Array)[] = []
  closed: CloseEvent | undefined

  constructor(address: string, first: ClientControl) {
    this.socket = new WebSocket(`ws://${address}/v1/relay`, { perMessageDeflate: false })
    this.socket.binaryType = 'arraybuffer'
    this.socket.addEventListener('open', () => this.send(first))
    this.socket.addEventListener('message', ({ data }) => {
      this.inbox.push(typeof data === 'string' ? data : new Uint8Array(data as ArrayBuffer))
    })
    this.socket.addEventListener('close', (event) => {
      this.closed = event
    })
  }

  send(message: ClientControl | Uint8Array) {
    this.socket.send(message instanceof Uint8Array ? message : JSON.stringify(message))
  }

  async read(): Promise<string | Uint8Array> {
    await until('a relay message', 10_000, () => this.inbox.length > 0 || this.closed !== undefined)
    const message = this.inbox.shift()
    assert(message !== undefined, `Closed early: ${this.closed?.code} ${this.closed?.reason}`)
    return message
  }

  async control<T extends ServerControl['type']>(type: T): Promise<Extract<ServerControl, { type: T }>> {
    const raw = await this.read()
    assert(typeof raw === 'string')
    const control = parseServerControl(raw)
    assert.equal(control.type, type)
    return control as Extract<ServerControl, { type: T }>
  }
}

async function pair(listener: Peer, targetId: string, appVia: string, desktopVia: string) {
  const app = new Peer(appVia, { v: 1, type: 'connect', targetId })
  const { sessionId, ownerEpoch } = await app.control('pending')
  // Notices about earlier sessions may still be queued on the listener.
  while (typeof listener.inbox[0] === 'string' && listener.inbox[0].includes('"session_closed"'))
    listener.inbox.shift()
  const { ticket } = await listener.control('offer')
  const desktop = new Peer(desktopVia, { v: 1, type: 'attach', sessionId, ownerEpoch, ticket })
  await desktop.control('pending')
  for (const peer of [app, desktop]) peer.send({ v: 1, type: 'start', sessionId, ownerEpoch })
  await Promise.all([app.control('ready'), desktop.control('ready')])
  let seq = 0n
  const exchange = async () => {
    seq++
    const cumulativeBytes = seq * 65_536n
    const frame = encodeFrame({ type: 'data', seq, cumulativeBytes, payload: randomBytes(65_536) })
    app.send(frame)
    assert.deepEqual(await desktop.read(), new Uint8Array(frame))
    const ack = encodeFrame({ type: 'ack', seq, cumulativeBytes })
    desktop.send(ack)
    assert.deepEqual(await app.read(), new Uint8Array(ack))
  }
  return { app, desktop, exchange }
}

const names = ['a', 'b', 'c'].map((name) => `${prefix}-${name}`)
const created: string[] = []
let network = false
try {
  await docker('network', 'create', prefix)
  network = true
  await Promise.all(
    names.map(async (name) => {
      created.push(name)
      await docker(
        ...['run', '--detach', '--name', name, '--network', prefix, '--network-alias', alias],
        ...['--read-only', '--cap-drop=ALL', '--publish', '127.0.0.1::8787'],
        ...['--env', `RELAY_PEER_HOST=${alias}`, '--env', 'RELAY_STALL_MS=1000'],
        ...['--env', 'RELAY_DRAIN_DELAY_MS=2000', image],
      )
    }),
  )
  const [a, b, c] = (await Promise.all(names.map((name) => docker('port', name, '8787/tcp')))) as [
    string,
    string,
    string,
  ]
  const status = async (address: string) =>
    fetch(`http://${address}/readyz`).then(
      (response) => response.status,
      () => 0,
    )
  // Every replica must have resolved both of the others from DNS.
  await until('replicas to discover each other', 25_000, async () =>
    (await Promise.all(names.map((name) => docker('logs', name)))).every((log) =>
      log.includes('"event":"peers_changed","peers":2'),
    ),
  )
  for (const address of [a, b, c]) assert.equal(await status(address), 200)

  const hostKey = randomBytes(32).toString('hex')
  const listener = new Peer(a, { v: 1, type: 'listen', hostKey })
  const { targetId } = await listener.control('listening')
  const crossed = await pair(listener, targetId, b, c)
  for (let index = 0; index < 16; index++) await crossed.exchange()
  console.log('Three sockets on three replicas shared one session')

  // SIGTERM on a replica that only carries the app socket: not ready, still serving, then drained.
  const stopping = docker('stop', '--time', '20', names[1] as string)
  await until('readiness to fail', 1500, async () => (await status(b)) === 503)
  const late = await pair(listener, targetId, b, a)
  await late.exchange()
  await crossed.exchange()
  for (const { app } of [crossed, late]) app.socket.close()
  await stopping
  await until('both sessions to end', 5000, () => listener.inbox.length === 2)
  assert.equal(await docker('inspect', '--format', '{{.State.ExitCode}}', names[1] as string), '0')
  console.log('A leaving replica kept serving, drained and exited cleanly')

  // A frozen owner sends no close frame; the replica in front of it has to notice by itself.
  const orphan = await pair(listener, targetId, c, c)
  await docker('pause', names[0] as string)
  const frozenAt = performance.now()
  await until('the orphaned socket to close', 10_000, () => orphan.app.closed !== undefined)
  console.log(`A frozen owner was detected after ${Math.round(performance.now() - frozenAt)} ms`)
  const moved = new Peer(c, { v: 1, type: 'listen', hostKey })
  assert.equal((await moved.control('listening')).targetId, targetId)
  await (await pair(moved, targetId, c, c)).exchange()
  console.log('The target moved to a surviving replica')
} catch (error) {
  for (const name of created) console.error(name, await docker('logs', '--tail', '40', name).catch(String))
  throw error
} finally {
  await Promise.all(created.map((name) => docker('rm', '--force', name).catch(() => {})))
  if (network) await docker('network', 'rm', prefix)
}
process.exit(0)
