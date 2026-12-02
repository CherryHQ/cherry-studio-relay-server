import { expect, test } from 'bun:test'

import {
  accessGrantProtocolPrefix,
  accessGrantProtocols,
  accessGrantSigningInput,
  base64UrlDecode,
  base64UrlEncode,
  decodeAccessGrant,
  encodeAccessGrant,
  encodeAccessGrantPayload,
  maxAccessGrantBytes,
  parseOfferedSubprotocols,
  relaySubprotocol,
} from '../src/index.js'

const signature = new Uint8Array(64).fill(9)
const payload = encodeAccessGrantPayload({ v: 1, aud: 'https://relay.example', exp: 2_000_000_000 })
const grant = encodeAccessGrant(payload, signature)
const segment = (value: unknown) => base64UrlEncode(new TextEncoder().encode(JSON.stringify(value)))

test('base64url is unpadded, round-trips every tail length and rejects non-canonical text', () => {
  for (let length = 0; length < 70; length++) {
    const bytes = Uint8Array.from({ length }, (_, i) => (i * 37 + length) & 0xff)
    const text = base64UrlEncode(bytes)
    expect(text).toBe(Buffer.from(bytes).toString('base64url'))
    expect(base64UrlDecode(text)).toEqual(bytes)
  }
  for (const text of ['A', 'AA==', 'AB', 'AAB', 'a+b/', 'ab cd'])
    expect(() => base64UrlDecode(text)).toThrow()
})

test('grant decode exposes exact claims, signing input and signature', () => {
  const decoded = decodeAccessGrant(grant)
  expect(decoded.claims).toEqual({ v: 1, aud: 'https://relay.example', exp: 2_000_000_000 })
  expect(decoded.signature).toEqual(signature)
  expect(new TextDecoder().decode(accessGrantSigningInput(payload))).toBe(`cherry-relay-grant-v1\0${payload}`)
  expect(decoded.signingInput).toEqual(accessGrantSigningInput(payload))
})

test('grant decode fails closed on unknown claims, bad lifetimes and malformed structure', () => {
  const sig = base64UrlEncode(signature)
  for (const claims of [
    { v: 2, aud: 'https://relay.example', exp: 10 },
    { v: 1, aud: 'https://relay.example', exp: 10, role: 'admin' },
    { v: 1, aud: '', exp: 10 },
    { v: 1, aud: 'https://relay.example', exp: '10' },
    { v: 1, aud: 'https://relay.example', exp: 1.5 },
    { v: 1, aud: 'https://relay.example', exp: 10, nbf: 10 },
    { v: 1, aud: 'https://relay.example', exp: 10, iat: 11 },
    { v: 1, aud: 'https://relay.example', exp: 10, sub: 'has space' },
    [1],
  ])
    expect(() => decodeAccessGrant(`${segment(claims)}.${sig}`)).toThrow()
  for (const text of [
    payload,
    `${payload}.${sig}.x`,
    `${payload}.${base64UrlEncode(new Uint8Array(63))}`,
    `${base64UrlEncode(new Uint8Array([0xff, 0xfe]))}.${sig}`,
    `${payload}.${sig}`.padEnd(maxAccessGrantBytes + 1, 'A'),
  ])
    expect(() => decodeAccessGrant(text)).toThrow()
  expect(() => encodeAccessGrant(payload, new Uint8Array(32))).toThrow()
})

test('subprotocol helpers carry the grant beside a selectable non-secret protocol', () => {
  const protocols = accessGrantProtocols(grant)
  expect(protocols).toEqual([relaySubprotocol, `${accessGrantProtocolPrefix}${grant}`])
  expect(() => accessGrantProtocols('not a grant')).toThrow()
  expect(parseOfferedSubprotocols(null)).toEqual({ relay: false, grant: undefined })
  expect(parseOfferedSubprotocols('chat, other')).toEqual({ relay: false, grant: undefined })
  expect(parseOfferedSubprotocols(protocols.join(', '))).toEqual({ relay: true, grant })
  expect(parseOfferedSubprotocols(` ${protocols[1]},${relaySubprotocol} `)).toEqual({ relay: true, grant })
  // Without the relay protocol, a server could only select (echo) the bearer grant.
  expect(() => parseOfferedSubprotocols(protocols[1])).toThrow()
  expect(() => parseOfferedSubprotocols([...protocols, protocols[1]].join(','))).toThrow()
  expect(() => parseOfferedSubprotocols('x'.repeat(4096))).toThrow()
})
