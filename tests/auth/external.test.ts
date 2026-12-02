import { expect, test } from 'bun:test'

import { admissionFromEnvironment } from '../../src/auth/external.js'

const env = {
  RELAY_AUTH_MODE: 'external',
  RELAY_AUTH_URL: 'https://policy.example/authorize',
  RELAY_AUTH_AUDIENCE: 'relay-production',
  RELAY_AUTH_SERVICE_TOKEN: 's'.repeat(32),
}
const input = { credential: 'relay-only-token', action: 'listen' as const, targetId: 'ab'.repeat(32) }
const lease = { subject: 'tenant:user', expiresAt: Date.now() + 60_000 }
const grant = { v: 1, allowed: true, ...lease }

test('only an explicitly valid configuration can enable external authorization', () => {
  expect(admissionFromEnvironment({})).toBeUndefined()
  expect(admissionFromEnvironment({ RELAY_AUTH_MODE: 'open' })).toBeUndefined()
  for (const bad of [
    { RELAY_AUTH_SERVICE_TOKEN: env.RELAY_AUTH_SERVICE_TOKEN },
    { ...env, RELAY_AUTH_MODE: 'opne' },
    { ...env, RELAY_AUTH_MODE: 'open' },
    { ...env, RELAY_AUTH_SERVICE_TOKEN: '' },
    { ...env, RELAY_AUTH_URL: 'http://policy.example' },
    { ...env, RELAY_AUTH_URL: 'https://secret@policy.example' },
    { ...env, RELAY_AUTH_URL: 'https://policy.example/?secret=value' },
    { ...env, RELAY_AUTH_AUDIENCE: '' },
    { ...env, RELAY_AUTH_MAX_CONNECTIONS_PER_SUBJECT: '0' },
    { ...env, RELAY_AUTH_MAX_CONNECTIONS_PER_SUBJECT: '513' },
  ])
    expect(() => admissionFromEnvironment(bad)).toThrow()
})

test('service authentication and client permission remain separate and redirects are disabled', async () => {
  const policy = admissionFromEnvironment(env, async (url, options) => {
    expect(url).toBe(env.RELAY_AUTH_URL)
    expect(options.method).toBe('POST')
    expect(options.redirect).toBe('manual')
    expect(new Headers(options.headers).get('authorization')).toBe(`Bearer ${env.RELAY_AUTH_SERVICE_TOKEN}`)
    expect(JSON.parse(String(options.body))).toEqual({ v: 1, audience: env.RELAY_AUTH_AUDIENCE, ...input })
    return Response.json(grant)
  })!
  expect(await policy.authorize(input, new AbortController().signal)).toEqual(lease)
  expect(policy.scope).not.toContain(env.RELAY_AUTH_SERVICE_TOKEN)
  expect(admissionFromEnvironment({ ...env, RELAY_AUTH_POLICY_VERSION: '2' })!.scope).not.toBe(policy.scope)
})

test('denials, errors, malformed grants and oversized streaming responses never authorize or leak bodies', async () => {
  const secret = 'upstream-secret-error'
  for (const response of [
    new Response(null, { status: 302, headers: { Location: 'https://other.example' } }),
    new Response(secret, { status: 403 }),
    new Response(secret, { status: 500 }),
    Response.json({ ...grant, allowed: false }),
    Response.json({ ...grant, v: 2 }),
    Response.json({ ...grant, subject: 'personal information\n' }),
    Response.json({ ...grant, expiresAt: 'tomorrow' }),
    new Response('{'),
    new Response(' '.repeat(4097) + JSON.stringify(grant)),
  ]) {
    const policy = admissionFromEnvironment(env, async () => response)!
    await expect(policy.authorize(input, new AbortController().signal)).rejects.toThrow(
      'Relay authorization denied',
    )
  }
  const policy = admissionFromEnvironment(env, async () => {
    throw new Error(secret)
  })!
  await expect(policy.authorize(input, new AbortController().signal)).rejects.toThrow(
    /^Relay authorization denied$/,
  )
})

test('disconnect aborts the outstanding HTTP request', async () => {
  let started!: () => void
  const waiting = new Promise<void>((resolve) => {
    started = resolve
  })
  const policy = admissionFromEnvironment(env, async (_url, options) => {
    started()
    return new Promise<Response>((_resolve, reject) => {
      options.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
  })!
  const controller = new AbortController()
  const authorized = policy.authorize(input, controller.signal)
  await waiting
  controller.abort()
  await expect(authorized).rejects.toThrow('Relay authorization denied')
})

test('unresponsive authorization requests time out', async () => {
  const policy = admissionFromEnvironment(
    env,
    async (_url, options) =>
      new Promise<Response>((_resolve, reject) => {
        options.signal!.addEventListener('abort', () => reject(new Error('timeout')), { once: true })
      }),
  )!
  await expect(policy.authorize(input, new AbortController().signal)).rejects.toThrow(
    'Relay authorization denied',
  )
})
