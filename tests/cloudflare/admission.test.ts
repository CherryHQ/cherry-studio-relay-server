import { expect, test } from 'bun:test'

import { encodeFrame } from '@cherrystudio/relay-protocol'

import type { AdmissionPolicy } from '../../src/auth/admission.js'
import { DurableRelayRuntime } from '../../src/cloudflare/runtime.js'
import { durableFixture } from './fixture.js'

const allow = (overrides: Partial<AdmissionPolicy> = {}): AdmissionPolicy => ({
  scope: 'test-policy',
  maxConnectionsPerSubject: 16,
  authorize: async () => ({ subject: 'user', expiresAt: 1_060_000 }),
  ...overrides,
})

test('missing credentials and unavailable authorization cannot register a target', async () => {
  for (const credential of [undefined, 'denied']) {
    let calls = 0
    const h = durableFixture(
      {},
      allow({
        authorize: async () => {
          calls++
          throw new Error('private upstream error')
        },
      }),
      credential,
    )
    const socket = await h.open({ v: 1, type: 'listen', hostKey: 'ab'.repeat(32) })
    expect(socket.reason).toBe('AUTH_DENIED')
    expect(calls).toBe(credential ? 1 : 0)
    expect(h.runtime.getStats().targets).toBe(0)
    expect(JSON.stringify(h.events)).not.toContain('private upstream error')
  }
})

test('hibernation preserves finite leases, subject reservations and DATA; credentials are not persisted', async () => {
  let calls = 0
  const h = durableFixture(
    {},
    allow({
      maxConnectionsPerSubject: 3,
      authorize: async () => {
        calls++
        return { subject: 'user', expiresAt: 1_060_000 }
      },
    }),
    'private-credential',
  )
  const host = await h.listen()
  const pair = await h.pair(host)
  h.hibernate()
  expect(h.runtime.nextDeadline).toBe(1_060_000)
  expect(
    JSON.stringify(
      h.sockets.map((socket) => socket.attachment),
      (_key, value) => (typeof value === 'bigint' ? String(value) : value),
    ),
  ).not.toContain('private-credential')
  const excess = await h.open({ v: 1, type: 'listen', hostKey: 'cd'.repeat(32) })
  expect(excess.reason).toBe('RESOURCE_EXHAUSTED')
  const frame = encodeFrame({ type: 'data', seq: 1n, cumulativeBytes: 1n, payload: new Uint8Array([7]) })
  await h.send(pair.app, frame)
  expect(pair.desktop.inbox).toContainEqual(frame)
  await h.send(pair.desktop, encodeFrame({ type: 'ack', seq: 1n, cumulativeBytes: 1n }))
  expect(calls).toBe(4)
  h.hibernate()
  h.advance(60_000)
  expect(host.socket.reason).toBe('AUTH_EXPIRED')
  expect(pair.app.readyState).not.toBe(1)
  expect(pair.desktop.readyState).not.toBe(1)
  expect(h.runtime.getStats().sessions).toBe(0)
})

test('enabling or changing admission policy rejects previously restored sessions', async () => {
  for (const initial of [undefined, allow()]) {
    const h = durableFixture({}, initial, initial ? 'credential' : undefined)
    const host = await h.listen()
    const pair = await h.pair(host)
    h.runtime.checkpoint()
    new DurableRelayRuntime(h.host, {}, allow({ scope: 'new-policy' }))
    expect(host.socket.readyState).not.toBe(1)
    expect(pair.app.readyState).not.toBe(1)
    expect(pair.desktop.readyState).not.toBe(1)
  }
})

test('transport receipts may arrive during authorization but duplicate admission cancels it', async () => {
  let release!: () => void
  let started!: () => void
  let aborted = false
  const waiting = new Promise<void>((resolve) => {
    started = resolve
  })
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const h = durableFixture(
    {},
    allow({
      authorize: async (_request, signal) => {
        signal.addEventListener('abort', () => {
          aborted = true
        })
        started()
        await gate
        return { subject: 'user', expiresAt: 1_060_000 }
      },
    }),
  )
  const socket = await h.open(undefined, false)
  const message = {
    v: 1 as const,
    type: 'listen' as const,
    hostKey: 'ab'.repeat(32),
    credential: 'credential',
  }
  const pending = h.send(socket, message)
  await waiting
  await h.receipts(socket)
  expect(socket.reason).toBeUndefined()
  await h.send(socket, message)
  expect(aborted).toBe(true)
  release()
  await pending
  expect(socket.reason).toBe('PROTOCOL_ERROR')
  expect(h.runtime.getStats().targets).toBe(0)
})

test('expired grants and authorization completing after the handshake deadline are rejected', async () => {
  const h = durableFixture(
    {},
    allow({ authorize: async () => ({ subject: 'user', expiresAt: 1_000_000 }) }),
    'credential',
  )
  expect((await h.open({ v: 1, type: 'listen', hostKey: 'ab'.repeat(32) })).reason).toBe('AUTH_DENIED')
  let started!: () => void
  let release!: () => void
  const waiting = new Promise<void>((resolve) => {
    started = resolve
  })
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const delayed = durableFixture(
    {},
    allow({
      authorize: async () => {
        started()
        await gate
        return { subject: 'user', expiresAt: 1_060_000 }
      },
    }),
  )
  const socket = await delayed.open()
  const pending = delayed.send(socket, {
    v: 1,
    type: 'listen',
    hostKey: 'ab'.repeat(32),
    credential: 'credential',
  })
  await waiting
  delayed.advance(5001)
  release()
  await pending
  expect(socket.reason).toBe('CANCELLED')
  expect(delayed.runtime.getStats().targets).toBe(0)
})
