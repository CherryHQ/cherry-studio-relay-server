import { expect, test } from 'bun:test'

import { accessGrantClockSkewSeconds, base64UrlEncode } from '@cherrystudio/relay-protocol'

import { readAccessGrantPolicy, readEnvironment, requireAccessGrantPolicy } from '../../src/config.js'
import { accessGrantPolicy, AccessGrantVerifier } from '../../src/core/grant.js'
import { grantIssuer } from '../harness/grants.js'

const audience = 'https://relay.example'

test('verifier admits only signed, in-window grants for this audience', async () => {
  const issuer = await grantIssuer(audience)
  const other = await grantIssuer(audience)
  const verifier = await AccessGrantVerifier.create({ audience, publicKeys: [issuer.publicKey] })
  const now = Date.now()
  const seconds = Math.floor(now / 1000)
  expect(await verifier.verify(await issuer.issue(), now)).toBeUndefined()
  expect(
    await verifier.verify(await issuer.issue({ sub: 'user-1', iat: seconds, nbf: seconds }), now),
  ).toBeUndefined()
  expect(await verifier.verify(undefined, now)).toBe('missing')
  expect(await verifier.verify('garbage', now)).toBe('malformed')
  expect(await verifier.verify(await issuer.issue({ aud: 'https://other.example' }), now)).toBe('audience')
  expect(await verifier.verify(await other.issue(), now)).toBe('signature')
  const expired = await issuer.issue({ exp: seconds - accessGrantClockSkewSeconds })
  expect(await verifier.verify(expired, now)).toBe('expired')
  // Small clock skew between issuer and relay is tolerated in both directions.
  expect(await verifier.verify(await issuer.issue({ exp: seconds - 1 }), now)).toBeUndefined()
  expect(
    await verifier.verify(await issuer.issue({ nbf: seconds + 30, exp: seconds + 300 }), now),
  ).toBeUndefined()
  const early = await issuer.issue({ nbf: seconds + accessGrantClockSkewSeconds + 5, exp: seconds + 300 })
  expect(await verifier.verify(early, now)).toBe('not_yet_valid')

  // Changing any signed byte invalidates the grant, even when the claims still parse.
  const valid = await issuer.issue()
  const [, signature] = valid.split('.')
  const forged = base64UrlEncode(
    new TextEncoder().encode(JSON.stringify({ v: 1, aud: audience, exp: seconds + 9999 })),
  )
  expect(await verifier.verify(`${forged}.${signature}`, now)).toBe('signature')
})

test('multiple public keys allow issuer key rotation', async () => {
  const [current, next] = await Promise.all([grantIssuer(audience), grantIssuer(audience)])
  const verifier = await AccessGrantVerifier.create({
    audience: `${audience}/`,
    publicKeys: [current.publicKey, next.publicKey],
  })
  expect(verifier.audience).toBe(audience)
  expect(await verifier.verify(await current.issue(), Date.now())).toBeUndefined()
  expect(await verifier.verify(await next.issue(), Date.now())).toBeUndefined()
})

test('aud is compared as a canonical origin, not as raw text', async () => {
  const issuer = await grantIssuer(audience)
  const verifier = await AccessGrantVerifier.create({ audience, publicKeys: [issuer.publicKey] })
  const now = Date.now()
  for (const aud of [`${audience}/`, 'https://RELAY.example', 'https://relay.example:443'])
    expect(await verifier.verify(await issuer.issue({ aud }), now)).toBeUndefined()
  for (const aud of [
    'relay.example',
    'http://relay.example',
    `${audience}/path`,
    'https://relay.example:8443',
    'https://other.example',
  ])
    expect(await verifier.verify(await issuer.issue({ aud }), now)).toBe('audience')
})

test('grant policy is opt-in and incomplete or invalid configuration fails closed', async () => {
  const { publicKey } = await grantIssuer(audience)
  expect(readAccessGrantPolicy({})).toBeUndefined()
  expect(readEnvironment({}).accessGrant).toBeUndefined()
  // Blank values mean unset, like the TLS variables: an uncommented but empty template stays open.
  expect(readAccessGrantPolicy({ RELAY_GRANT_AUDIENCE: '', RELAY_GRANT_PUBLIC_KEYS: ' ' })).toBeUndefined()
  expect(
    readEnvironment({ RELAY_GRANT_AUDIENCE: '', RELAY_GRANT_PUBLIC_KEYS: '' }).accessGrant,
  ).toBeUndefined()
  expect(
    readAccessGrantPolicy({
      RELAY_GRANT_AUDIENCE: audience,
      RELAY_GRANT_PUBLIC_KEYS: ` ${publicKey}, ${publicKey}`,
    }),
  ).toEqual({ audience, publicKeys: [publicKey] })
  for (const env of [
    { RELAY_GRANT_AUDIENCE: audience },
    { RELAY_GRANT_PUBLIC_KEYS: publicKey },
    { RELAY_GRANT_AUDIENCE: '', RELAY_GRANT_PUBLIC_KEYS: publicKey },
    { RELAY_GRANT_AUDIENCE: 'http://relay.example', RELAY_GRANT_PUBLIC_KEYS: publicKey },
    { RELAY_GRANT_AUDIENCE: `${audience}/path`, RELAY_GRANT_PUBLIC_KEYS: publicKey },
    { RELAY_GRANT_AUDIENCE: audience, RELAY_GRANT_PUBLIC_KEYS: publicKey.toUpperCase() },
    { RELAY_GRANT_AUDIENCE: audience, RELAY_GRANT_PUBLIC_KEYS: `${publicKey},` },
  ])
    expect(() => readEnvironment(env)).toThrow()
  expect(() =>
    accessGrantPolicy(
      audience,
      Array.from({ length: 9 }, (_, i) => `${i}`.repeat(64)),
    ),
  ).toThrow()
})

test('the official policy reader never returns open admission', async () => {
  const { publicKey } = await grantIssuer(audience)
  for (const env of [
    {},
    { RELAY_GRANT_AUDIENCE: '', RELAY_GRANT_PUBLIC_KEYS: '' },
    { RELAY_GRANT_AUDIENCE: '  ', RELAY_GRANT_PUBLIC_KEYS: ' ' },
    { RELAY_GRANT_AUDIENCE: audience },
    { RELAY_GRANT_PUBLIC_KEYS: publicKey },
    { RELAY_GRANT_AUDIENCE: audience, RELAY_GRANT_PUBLIC_KEYS: '' },
    { RELAY_GRANT_AUDIENCE: audience, RELAY_GRANT_PUBLIC_KEYS: 'not-a-key' },
  ])
    expect(() => requireAccessGrantPolicy(env)).toThrow()
  expect(
    requireAccessGrantPolicy({ RELAY_GRANT_AUDIENCE: audience, RELAY_GRANT_PUBLIC_KEYS: publicKey }),
  ).toEqual({
    audience,
    publicKeys: [publicKey],
  })
})
