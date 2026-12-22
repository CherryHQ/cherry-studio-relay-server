import { afterEach, expect, test } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'

import {
  accessGrantProtocols,
  type ClientControl,
  encodeFrame,
  type RelayOffer,
  targetKeyDomain,
} from '@cherrystudio/relay-protocol'

import type { RuntimeConfig } from '../../src/config.js'
import { AccessGrantVerifier } from '../../src/core/grant.js'
import { grantIssuer } from '../harness/grants.js'
import { runtimeFixture, until } from './fixture.js'

type Replica = ReturnType<typeof runtimeFixture>
const running = new Set<Replica>()
/** Stands in for headless DNS: every replica sees this list, including itself. */
let addresses: string[] = []

async function replica(
  config: Partial<RuntimeConfig> = {},
  options: Omit<Parameters<typeof runtimeFixture>[0] & object, 'config' | 'cluster'> = {},
): Promise<Replica> {
  const item = runtimeFixture({ ...options, config, cluster: { port: 0, discover: async () => addresses } })
  running.add(item)
  addresses = [...addresses, `127.0.0.1:${item.runtime.peerServer?.port}`]
  await Promise.all([...running].map(sync))
  return item
}
/** Applies a membership change now instead of waiting for the periodic refresh. */
const sync = (item: Replica) =>
  (item.runtime as unknown as { directory: { refresh(): Promise<void> } }).directory.refresh()

afterEach(async () => {
  await Promise.all([...running].map((item) => item.dispose()))
  running.clear()
  addresses = []
})

const data = (seq = 1n, size = 4) =>
  encodeFrame({
    type: 'data',
    seq,
    cumulativeBytes: seq * BigInt(size),
    payload: new Uint8Array(size).fill(7),
  })
const ack = (seq = 1n, size = 4) => encodeFrame({ type: 'ack', seq, cumulativeBytes: seq * BigInt(size) })
const attachment = (offer: RelayOffer): ClientControl => ({
  v: 1,
  type: 'attach',
  sessionId: offer.sessionId,
  ownerEpoch: offer.ownerEpoch,
  ticket: offer.ticket,
})

/** Listener on `home`, app through `appVia`, desktop data socket through `desktopVia`. */
async function pairAcross(
  host: Awaited<ReturnType<Replica['listen']>>,
  appVia: Replica,
  desktopVia: Replica,
) {
  const app = await appVia.open({ v: 1, type: 'connect', targetId: host.info.targetId })
  const selection = await app.control('pending')
  const offer = await host.peer.control('offer')
  const desktop = await desktopVia.open(attachment(offer))
  await desktop.control('pending')
  const start: ClientControl = {
    v: 1,
    type: 'start',
    sessionId: selection.sessionId,
    ownerEpoch: selection.ownerEpoch,
  }
  app.send(start)
  desktop.send(start)
  await Promise.all([app.control('ready'), desktop.control('ready')])
  return { app, desktop, offer }
}

test('all three sockets may land on different replicas and still share one session', async () => {
  const [a, b, c] = [await replica(), await replica(), await replica()]
  const host = await a.listen()
  const { app, desktop } = await pairAcross(host, b, c)
  for (let seq = 1n; seq <= 32n; seq++) {
    app.send(data(seq, 65_536))
    expect(await desktop.binary()).toEqual(data(seq, 65_536))
    desktop.send(ack(seq, 65_536))
    expect(await app.binary()).toEqual(ack(seq, 65_536))
  }
  desktop.send(data())
  expect(await app.binary()).toEqual(data())
  expect(a.runtime.getStats()).toMatchObject({ activeSessions: 1, routedConnections: 0 })
  expect(b.runtime.getStats()).toMatchObject({ activeSessions: 0, routedConnections: 1 })
  app.send(encodeFrame({ type: 'close', reason: 'NORMAL' }))
  expect((await desktop.closed).code).toBe(1000)
  expect((await host.peer.control('session_closed')).reason).toBe('NORMAL')
  await until(() => a.runtime.getStats().connections === 1)
  for (const item of [b, c])
    await until(() => item.runtime.getStats().connections === 0 && item.runtime.getStats().bufferBytes === 0)
})

test('close codes survive the hop: offline targets, bad tickets and protocol errors', async () => {
  const [a, b] = [await replica(), await replica()]
  const offline = await b.open({ v: 1, type: 'connect', targetId: 'ab'.repeat(32) })
  expect((await offline.closed).reason).toBe('TARGET_OFFLINE')
  const host = await a.listen()
  const app = await b.open({ v: 1, type: 'connect', targetId: host.info.targetId })
  await app.control('pending')
  const offer = await host.peer.control('offer')
  const forged = await b.open({ ...attachment(offer), ticket: 'ff'.repeat(32) } as ClientControl)
  expect((await forged.closed).reason).toBe('INVALID_TICKET')
  const unknown = await b.open({ ...attachment(offer), ownerEpoch: 'another' } as ClientControl)
  expect((await unknown.closed).reason).toBe('INVALID_TICKET')
  app.send(data()) // DATA before ready is still judged by the owner.
  expect((await app.closed).code).toBe(1002)
  await host.peer.control('session_closed')
})

test('a target has one listener across replicas, and a dead one is probed and replaced', async () => {
  const [a, b] = [await replica({ stallMs: 300 }), await replica({ stallMs: 300 })]
  const host = await a.listen()
  const duplicate = () => b.open({ v: 1, type: 'listen', hostKey: host.hostKey })
  expect((await (await duplicate()).closed).reason).toBe('TARGET_BUSY')
  await Bun.sleep(400) // Answered the probe, so it keeps the target.
  expect(host.peer.socket.readyState).toBe(WebSocket.OPEN)
  host.peer.autoReceipts = false
  expect((await (await duplicate()).closed).reason).toBe('TARGET_BUSY')
  expect((await host.peer.closed).reason).toBe('STALLED')
  const moved = await b.listen(host.hostKey)
  expect(moved.info.targetId).toBe(host.info.targetId)
  await pairAcross(moved, a, a)
})

test('simultaneous registrations on every replica admit at most one listener', async () => {
  const items = [await replica(), await replica(), await replica()]
  let admitted = 0
  for (let round = 0; round < 30; round++) {
    const hostKey = randomBytes(32).toString('hex')
    const peers = await Promise.all(items.map((item) => item.open()))
    const outcomes = peers.map((peer) =>
      Promise.race([peer.control('listening').then(() => 1), peer.closed.then(() => 0)]),
    )
    for (const peer of peers) peer.send({ v: 1, type: 'listen', hostKey })
    const winners = (await Promise.all(outcomes)).reduce<number>((sum, value) => sum + value, 0)
    expect(winners).toBeLessThanOrEqual(1)
    admitted += winners
    for (const peer of peers) peer.socket.terminate()
  }
  expect(admitted).toBeGreaterThan(0)
})

test('of two overlapping registrations the lower epoch wins, and the other learns that it lost', async () => {
  // A slow third peer holds the registration open while a rival claim arrives.
  const slow = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async () => {
      await Bun.sleep(150)
      return Response.json({ found: false })
    },
  })
  try {
    addresses = [`127.0.0.1:${slow.port}`]
    const a = await replica()
    const rival = async (claimant: string) => {
      const hostKey = randomBytes(32).toString('hex')
      const targetId = createHash('sha256').update(targetKeyDomain).update(hostKey).digest('hex')
      const peer = await a.open({ v: 1, type: 'listen', hostKey })
      await Bun.sleep(50)
      const response = await fetch(`http://127.0.0.1:${a.runtime.peerServer?.port}/internal/v1/locate`, {
        method: 'POST',
        body: JSON.stringify({ kind: 'claim', targetId, claimant }),
      })
      return { peer, answer: await response.json() }
    }
    const lost = await rival('0')
    expect(lost.answer).toEqual({ found: false })
    expect((await lost.peer.closed).reason).toBe('TARGET_BUSY')
    const won = await rival('z')
    expect(won.answer).toEqual({ found: true })
    await won.peer.control('listening')
  } finally {
    await slow.stop(true)
  }
})

test('an unreachable replica delays routing by at most the peer timeout', async () => {
  const silent = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Promise<Response>(() => {}) })
  try {
    addresses = [`127.0.0.1:${silent.port}`, '127.0.0.1:1']
    const a = await replica({ peerTimeoutMs: 200 })
    const b = await replica({ peerTimeoutMs: 200 })
    const started = performance.now()
    const host = await a.listen()
    expect(performance.now() - started).toBeLessThan(1000)
    const next = performance.now()
    await pairAcross(host, b, b)
    expect(performance.now() - next).toBeLessThan(1000) // A positive answer does not wait for the rest.
  } finally {
    await silent.stop(true)
  }
})

test('the owner disappearing ends the routed socket instead of leaving it open', async () => {
  const [a, b] = [await replica(), await replica()]
  const host = await a.listen()
  const { app } = await pairAcross(host, b, a)
  await a.runtime.stop(0)
  expect((await app.closed).reason).toBe('RELAY_UNAVAILABLE')
  await until(() => b.runtime.getStats().connections === 0)
})

test('the internal port enforces grants and never registers listeners', async () => {
  const audience = 'https://relay.example'
  const issuer = await grantIssuer(audience)
  const accessGrant = await AccessGrantVerifier.create({ audience, publicKeys: [issuer.publicKey] })
  const grant = await issuer.issue()
  const protocols = () => accessGrantProtocols(grant)
  const [a, b] = [
    await replica({}, { accessGrant, protocols }),
    await replica({}, { accessGrant, protocols }),
  ]
  const host = await a.listen()
  await pairAcross(host, b, b)
  const internal = `127.0.0.1:${a.runtime.peerServer?.port}`
  const query = JSON.stringify({ kind: 'target', targetId: host.info.targetId })
  const locate = `http://${internal}/internal/v1/locate`
  expect((await fetch(locate, { method: 'POST', body: query })).status).toBe(401)
  expect((await fetch(`http://${internal}/v1/relay`)).status).toBe(401)
  const headers = { authorization: `Bearer ${grant}` }
  expect(await (await fetch(locate, { method: 'POST', body: query, headers })).json()).toEqual({
    found: true,
  })
  expect((await fetch(locate, { method: 'POST', body: '{}', headers })).status).toBe(400)
  const publicUrl = a.url.replace('/v1/relay', '/internal/v1/locate').replace('ws:', 'http:')
  expect((await fetch(publicUrl, { headers })).status).toBe(404)
  const direct = new WebSocket(`ws://${internal}/v1/relay`, { protocols: protocols() })
  const closed = new Promise<CloseEvent>((resolve) => direct.addEventListener('close', resolve))
  direct.addEventListener('open', () =>
    direct.send(JSON.stringify({ v: 1, type: 'listen', hostKey: 'ab'.repeat(32) })),
  )
  expect((await closed).code).toBe(1002)
})

test('a replica is not ready until it has discovered its peers', async () => {
  let fail = true
  const item = runtimeFixture({
    cluster: {
      port: 0,
      discover: async () => {
        if (fail) throw new Error('DNS unavailable')
        return []
      },
    },
  })
  running.add(item)
  const ready = async () => (await fetch(`http://127.0.0.1:${item.runtime.server.port}/readyz`)).status
  await Bun.sleep(20)
  expect(await ready()).toBe(503)
  fail = false
  await sync(item)
  expect(await ready()).toBe(200)
})

test('a rolling update replaces every replica while clients keep connecting', async () => {
  const config = { drainDelayMs: 300, drainMs: 3000, connectionsPerSecond: 1000 }
  const old = [await replica(config), await replica(config)]
  let turn = 0
  const live = () =>
    [...running].filter((item) => !item.runtime.getStats().draining) as [Replica, ...Replica[]]
  // The balancer keeps sending traffic to a leaving replica for a while after readiness fails.
  const lagging = new Map<Replica, number>()
  const balanced = () => {
    const now = performance.now()
    const pool = [...live(), ...[...lagging].filter(([, until]) => now < until).map(([item]) => item)]
    return pool[turn++ % pool.length] as Replica
  }
  const desktop = { hostKey: randomBytes(32).toString('hex'), stop: false, reconnects: 0, refused: 0 }
  let current: Awaited<ReturnType<Replica['listen']>> | undefined
  const listener = (async () => {
    while (!desktop.stop) {
      try {
        current = await balanced().listen(desktop.hostKey)
        await current.peer.closed
        current = undefined
        desktop.reconnects++
      } catch {
        desktop.refused++
      }
      await Bun.sleep(20)
    }
  })()
  await until(() => current !== undefined)
  const longLived = await pairAcross(
    current as NonNullable<typeof current>,
    old[0] as Replica,
    old[1] as Replica,
  )

  const results = { ok: 0, offline: 0, other: 0 }
  let stop = false
  const traffic = (async () => {
    while (!stop) {
      const host = current
      if (!host) {
        await Bun.sleep(5)
        continue
      }
      try {
        const pair = await pairAcross(host, balanced(), balanced())
        pair.app.send(data())
        await pair.desktop.binary()
        pair.app.socket.terminate()
        await host.peer.control('session_closed')
        results.ok++
      } catch {
        if (current === host) results.other++
        else results.offline++
      }
    }
  })()

  await Bun.sleep(100)
  const fresh = [await replica(config), await replica(config)]
  const stopping = old.map((item) => {
    lagging.set(item, performance.now() + 250)
    return item.runtime.stop()
  })
  // An established session outlives the switch and drains on the old replicas.
  await until(() => old.every((item) => item.runtime.getStats().targets <= 1) && desktop.reconnects > 0, 4000)
  await until(() => current !== undefined)
  const before = results.ok
  await until(() => results.ok > before + 5, 4000)
  longLived.app.send(data())
  expect(await longLived.desktop.binary()).toEqual(data())
  longLived.app.socket.terminate()
  await Promise.all(stopping)
  for (const item of old) running.delete(item)
  stop = true
  await traffic
  desktop.stop = true
  current?.peer.socket.terminate()
  await listener

  console.log('rolling update', { ...results, reconnects: desktop.reconnects, refused: desktop.refused })
  expect(results.other).toBe(0)
  expect(desktop.reconnects).toBeLessThanOrEqual(3) // One move, plus the final teardown above.
  expect(fresh.reduce((sum, item) => sum + item.runtime.getStats().sessionsCreated, 0)).toBeGreaterThan(5)
}, 15_000)

test('listeners are released gradually on shutdown', async () => {
  const [a] = [await replica({ drainDelayMs: 50, connectionsPerSecond: 40 }), await replica()]
  const hosts = await Promise.all(Array.from({ length: 8 }, () => a.listen()))
  const closedAt: number[] = []
  for (const host of hosts) void host.peer.closed.then(() => closedAt.push(performance.now()))
  const stopped = a.runtime.stop()
  await Bun.sleep(20)
  expect(closedAt).toHaveLength(0) // Still serving while the balancer catches up.
  await stopped
  await until(() => closedAt.length === 8)
  expect(Math.max(...closedAt) - Math.min(...closedAt)).toBeGreaterThan(200)
})
