import { afterEach, expect, test } from 'bun:test'

import { attachRelayStream, connectRelayStream, RelayAccessGrantError } from '@cherrystudio/relay-client'
import {
  accessGrantProtocolPrefix,
  accessGrantProtocols,
  relaySubprotocol,
} from '@cherrystudio/relay-protocol'
import { defaultLogger } from '@libp2p/logger'

import type { BunRelayOptions } from '../../src/bun/runtime.js'
import { AccessGrantVerifier } from '../../src/core/grant.js'
import { grantIssuer } from '../harness/grants.js'
import { RawPeer, runtimeFixture } from './fixture.js'

const audience = 'https://relay.example'
const fixtures: ReturnType<typeof runtimeFixture>[] = []
const controllers: AbortController[] = []
function fixture(options: Parameters<typeof runtimeFixture>[0] = {}) {
  const result = runtimeFixture(options)
  fixtures.push(result)
  return result
}
afterEach(async () => {
  for (const controller of controllers.splice(0)) controller.abort()
  for (const item of fixtures.splice(0)) await item.dispose()
})

async function official() {
  const issuer = await grantIssuer(audience)
  const accessGrant = await AccessGrantVerifier.create({ audience, publicKeys: [issuer.publicKey] })
  return { issuer, options: { accessGrant } satisfies BunRelayOptions }
}

function upgrade(url: string, protocol?: string) {
  return fetch(url.replace(/^ws/, 'http'), {
    headers: {
      connection: 'Upgrade',
      upgrade: 'websocket',
      'sec-websocket-version': '13',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
      ...(protocol ? { 'sec-websocket-protocol': protocol } : {}),
    },
  })
}

test('official endpoint rejects upgrades without a valid grant before allocating a socket', async () => {
  const { issuer, options } = await official()
  const other = await grantIssuer(audience)
  const h = fixture(options)
  expect((await upgrade(h.url)).status).toBe(401)
  for (const grant of [
    await other.issue(),
    await issuer.issue({ aud: 'https://other.example' }),
    await issuer.issue({ exp: Math.floor(Date.now() / 1000) - 3600 }),
  ]) {
    const response = await upgrade(h.url, accessGrantProtocols(grant).join(', '))
    expect(response.status).toBe(401)
    expect(await response.text()).not.toContain(grant)
  }
  // A grant without the relay subprotocol would force the server to echo the bearer grant.
  expect((await upgrade(h.url, `${accessGrantProtocolPrefix}${await issuer.issue()}`)).status).toBe(400)
  const peer = new RawPeer(h.url)
  await expect(peer.opened).rejects.toThrow()
  expect(h.runtime.getStats()).toMatchObject({ connections: 0, acceptedConnections: 0, grantRejections: 5 })
  // Health probes stay unauthenticated.
  expect((await fetch(h.url.replace(/^ws(.*)\/v1\/relay$/, 'http$1/readyz'))).status).toBe(200)
})

test('valid grants admit listen, connect and attach and select only the relay subprotocol', async () => {
  const { issuer, options } = await official()
  const grant = await issuer.issue()
  const h = fixture({ ...options, protocols: () => accessGrantProtocols(grant) })
  const host = await h.listen()
  expect(host.peer.socket.protocol).toBe(relaySubprotocol)
  const pair = await h.pair(host)
  await pair.ready()
  expect(pair.app.socket.protocol).toBe(relaySubprotocol)
  expect(pair.desktop.socket.protocol).toBe(relaySubprotocol)
  expect(h.runtime.getStats()).toMatchObject({
    activeSessions: 1,
    grantRejections: 0,
    acceptedConnections: 3,
  })
})

test('admission is checked once; an accepted connection outlives its grant', async () => {
  const { issuer, options } = await official()
  const grant = await issuer.issue({ exp: Math.floor(Date.now() / 1000) + 1 - 60 })
  const h = fixture({ ...options, protocols: () => accessGrantProtocols(grant) })
  const host = await h.listen()
  // exp + clock skew lands within the next second; wait until the same grant is refused.
  await Bun.sleep(1100)
  expect((await upgrade(h.url, accessGrantProtocols(grant).join(','))).status).toBe(401)
  host.peer.send({ v: 1, type: 'cancel', sessionId: 'missing' })
  await Bun.sleep(20)
  expect(host.peer.socket.readyState).toBe(WebSocket.OPEN)
})

test('relay-client presents the grant for connect and attach', async () => {
  const { issuer, options } = await official()
  const grant = await issuer.issue()
  const h = fixture({ ...options, protocols: () => accessGrantProtocols(grant) })
  const host = await h.listen()
  const controller = new AbortController()
  controllers.push(controller)
  const offered: (readonly string[] | undefined)[] = []
  const client = {
    origin: `http://127.0.0.1:${h.runtime.server.port}`,
    allowLoopbackHttp: true,
    accessGrant: grant,
    createSocket: (url: string, protocols?: readonly string[]) => {
      offered.push(protocols)
      return new WebSocket(url, protocols ? [...protocols] : undefined)
    },
    signal: controller.signal,
    log: defaultLogger().forComponent('grant-test'),
  }
  const connecting = connectRelayStream(host.info.targetId, client)
  const offer = await host.peer.control('offer')
  await Promise.all([connecting, attachRelayStream(offer, client)])
  expect(offered).toEqual([accessGrantProtocols(grant), accessGrantProtocols(grant)])
  const { accessGrant: _grant, ...withoutGrant } = client
  await expect(connectRelayStream(host.info.targetId, withoutGrant)).rejects.toThrow()
})

test('legacy socket factories that drop protocols get a grant-specific error', async () => {
  const { issuer, options } = await official()
  const grant = await issuer.issue()
  const controller = new AbortController()
  controllers.push(controller)
  const client = (port: number) => ({
    origin: `http://127.0.0.1:${port}`,
    allowLoopbackHttp: true,
    accessGrant: grant,
    // Written before accessGrant existed: protocols are silently ignored.
    createSocket: (url: string) => new WebSocket(url),
    signal: controller.signal,
    log: defaultLogger().forComponent('grant-test'),
  })
  const targetId = '01'.repeat(32)
  // Official relay: the upgrade is refused with 401, which a WebSocket client sees only as a close.
  const protectedRelay = fixture(options)
  const refused = await connectRelayStream(targetId, client(protectedRelay.runtime.server.port ?? 0)).catch(
    (error: unknown) => error,
  )
  expect(refused).toBeInstanceOf(RelayAccessGrantError)
  expect((refused as RelayAccessGrantError).reason).toBe('upgrade_refused')
  expect(protectedRelay.runtime.getStats().grantRejections).toBe(1)
  // Open relay: the socket opens, but without the relay subprotocol, so the wiring bug is named.
  const openRelay = fixture()
  const dropped = await connectRelayStream(targetId, client(openRelay.runtime.server.port ?? 0)).catch(
    (error: unknown) => error,
  )
  expect(dropped).toBeInstanceOf(RelayAccessGrantError)
  expect((dropped as RelayAccessGrantError).reason).toBe('protocols_not_forwarded')
})

test('self-hosted relays keep open admission and never echo an offered grant', async () => {
  const issuer = await grantIssuer(audience)
  const plain = fixture()
  const host = await plain.listen()
  expect(host.peer.socket.protocol).toBe('')
  await (await plain.pair(host)).ready()
  const grant = await issuer.issue()
  const offered = new RawPeer(plain.url, undefined, accessGrantProtocols(grant))
  await offered.opened
  expect(offered.socket.protocol).toBe(relaySubprotocol)
  offered.socket.terminate()
  expect(plain.runtime.getStats().grantRejections).toBe(0)
})

test('diagnostics omit bearer credentials and peer close text', async () => {
  const { issuer, options } = await official()
  const h = fixture(options)
  const grant = await issuer.issue()
  const entries: string[] = []
  const { log, warn } = console
  try {
    console.log = console.warn = (line) => entries.push(String(line))
    const peer = new RawPeer(h.url, undefined, accessGrantProtocols(grant))
    await peer.opened
    peer.socket.close(1000, 'private-close-message')
    await peer.closed
    await upgrade(
      h.url,
      accessGrantProtocols(await issuer.issue({ aud: 'https://wrong.example' })).join(', '),
    )
  } finally {
    console.log = log
    console.warn = warn
  }
  const logs = entries.join('\n')
  expect(logs).toContain('socket_opened')
  expect(logs).toContain('socket_closed')
  expect(logs).toContain('"cause":"audience"')
  expect(logs).not.toContain(grant)
  expect(logs).not.toContain('private-close-message')
})
