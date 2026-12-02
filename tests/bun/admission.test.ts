import { afterEach, expect, test } from 'bun:test'

import { encodeFrame } from '@cherrystudio/relay-protocol'

import type { AdmissionPolicy, AdmissionRequest } from '../../src/auth/admission.js'
import { runtimeFixture, until } from './fixture.js'

const fixtures: ReturnType<typeof runtimeFixture>[] = []
function fixture(policy: AdmissionPolicy, credential?: string, handshakeMs = 5000) {
  const h = runtimeFixture({
    admission: policy,
    ...(credential === undefined ? {} : { credential }),
    config: { handshakeMs },
  })
  fixtures.push(h)
  return h
}
afterEach(async () => {
  for (const h of fixtures.splice(0)) await h.dispose()
})
const allow = (overrides: Partial<AdmissionPolicy> = {}): AdmissionPolicy => ({
  scope: 'test-policy',
  maxConnectionsPerSubject: 16,
  authorize: async () => ({ subject: 'user', expiresAt: Date.now() + 60_000 }),
  ...overrides,
})

test('anonymous and denied sockets cannot create listeners, and upstream failures fail closed', async () => {
  for (const credential of [undefined, 'denied']) {
    let calls = 0
    const h = fixture(
      allow({
        authorize: async () => {
          calls++
          throw new Error('private upstream error')
        },
      }),
      credential,
    )
    const socket = await h.open({ v: 1, type: 'listen', hostKey: 'ab'.repeat(32) })
    expect((await socket.closed).reason).toBe('AUTH_DENIED')
    expect(calls).toBe(credential ? 1 : 0)
    expect(h.runtime.getStats().targets).toBe(0)
  }
})

test('all roles require grants; only public target/session metadata reaches the policy; DATA does not', async () => {
  const requests: AdmissionRequest[] = []
  const h = fixture(
    allow({
      authorize: async (request) => {
        requests.push(request)
        return { subject: 'user', expiresAt: Date.now() + 60_000 }
      },
    }),
    'relay-credential',
  )
  const host = await h.listen()
  const pair = await h.pair(host)
  await pair.ready()
  expect(requests.map((request) => request.action)).toEqual(['listen', 'connect', 'attach'])
  expect(requests.every((request) => request.targetId === host.info.targetId)).toBe(true)
  expect(JSON.stringify(requests)).not.toContain(host.hostKey)
  expect(JSON.stringify(requests)).not.toContain(pair.offer.ticket)
  const frame = encodeFrame({
    type: 'data',
    seq: 1n,
    cumulativeBytes: 3n,
    payload: new Uint8Array([1, 2, 3]),
  })
  pair.app.send(frame)
  expect(await pair.desktop.binary()).toEqual(frame)
  expect(requests).toHaveLength(3)
})

test('concurrent authorization results cannot exceed one identity connection limit', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const h = fixture(
    allow({
      maxConnectionsPerSubject: 1,
      authorize: async () => {
        await gate
        return { subject: 'same-user', expiresAt: Date.now() + 60_000 }
      },
    }),
    'credential',
  )
  const peers = await Promise.all(
    ['ab', 'cd'].map((value) => h.open({ v: 1, type: 'listen', hostKey: value.repeat(32) })),
  )
  release()
  expect((await Promise.race(peers.map((peer) => peer.closed))).reason).toBe('RESOURCE_EXHAUSTED')
  expect(h.runtime.getStats().targets).toBe(1)
})

test('late authorization cannot revive a timed-out socket', async () => {
  let release!: () => void
  let aborted = false
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const h = fixture(
    allow({
      authorize: async (_request, signal) => {
        signal.addEventListener('abort', () => {
          aborted = true
        })
        await gate
        return { subject: 'user', expiresAt: Date.now() + 60_000 }
      },
    }),
    'credential',
    100,
  )
  const peer = await h.open({ v: 1, type: 'listen', hostKey: 'ab'.repeat(32) })
  await peer.closed
  expect(aborted).toBe(true)
  release()
  await until(() => h.runtime.getStats().connections === 0)
  expect(h.runtime.getStats().targets).toBe(0)
})

test('lease expiry closes idle listeners and established data connections', async () => {
  const expiresAt = Date.now() + 500
  const h = fixture(allow({ authorize: async () => ({ subject: 'user', expiresAt }) }), 'credential')
  const host = await h.listen()
  const pair = await h.pair(host)
  await pair.ready()
  await Promise.all([host.peer.closed, pair.app.closed, pair.desktop.closed])
  expect(h.runtime.getStats().targets).toBe(0)
  expect(h.runtime.getStats().activeSessions).toBe(0)
})

test('expired and unbounded grants are rejected', async () => {
  for (const expiresAt of [Date.now() - 1, Date.now() + 48 * 3600_000]) {
    const h = fixture(allow({ authorize: async () => ({ subject: 'user', expiresAt }) }), 'credential')
    const peer = await h.open({ v: 1, type: 'listen', hostKey: 'ab'.repeat(32) })
    expect((await peer.closed).reason).toBe('AUTH_DENIED')
  }
})
