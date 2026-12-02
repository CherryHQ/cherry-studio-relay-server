import { RelayProtocolError } from './errors.js'

/** Selected by the relay whenever a client offers it; never select a grant entry. */
export const relaySubprotocol = 'cherry-relay.v1'
/** A grant travels as one Sec-WebSocket-Protocol entry: prefix + `payload.signature`. */
export const accessGrantProtocolPrefix = 'cherry-relay.grant.'
/** Ed25519 signs UTF-8(accessGrantDomain + payload segment). */
export const accessGrantDomain = 'cherry-relay-grant-v1\0'
export const maxAccessGrantBytes = 1024
export const accessGrantClockSkewSeconds = 60

/** Signed by the official issuer. Times are Unix seconds. Unknown claims are rejected so that a
 * policy the relay cannot enforce never silently passes. */
export interface AccessGrantClaims {
  readonly v: 1
  /** Canonical relay origin, for example `https://relay.example.com`. */
  readonly aud: string
  readonly exp: number
  readonly nbf?: number
  readonly iat?: number
  /** Opaque issuer subject for the issuer's own audit; the relay does not interpret it. */
  readonly sub?: string
}

export interface DecodedAccessGrant {
  readonly claims: AccessGrantClaims
  readonly signingInput: Uint8Array<ArrayBuffer>
  readonly signature: Uint8Array<ArrayBuffer>
}

export interface OfferedSubprotocols {
  /** Whether the client offered relaySubprotocol, which the relay must then select. */
  readonly relay: boolean
  readonly grant: string | undefined
}

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const grantPattern = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/
const claimNames = new Set(['v', 'aud', 'exp', 'nbf', 'iat', 'sub'])

export function base64UrlEncode(bytes: Uint8Array): string {
  let result = ''
  for (let i = 0; i < bytes.byteLength; i += 3) {
    const chunk = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0)
    const chars = Math.min(4, Math.ceil(((bytes.byteLength - i) * 8) / 6))
    for (let j = 0; j < chars; j++) result += alphabet[(chunk >> (18 - 6 * j)) & 63]
  }
  return result
}

/** Strict unpadded base64url: rejects padding, foreign characters and non-zero trailing bits. */
export function base64UrlDecode(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) {
    throw new RelayProtocolError('Invalid base64url')
  }
  const result = new Uint8Array(Math.floor((text.length * 6) / 8))
  let buffer = 0
  let bits = 0
  let offset = 0
  for (const char of text) {
    buffer = ((buffer << 6) | alphabet.indexOf(char)) & 0xffffff
    bits += 6
    if (bits >= 8) {
      bits -= 8
      result[offset++] = (buffer >> bits) & 0xff
    }
  }
  if (buffer & ((1 << bits) - 1)) throw new RelayProtocolError('Invalid base64url')
  return result
}

function seconds(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new RelayProtocolError(`Invalid access grant ${name}`)
  }
  return value as number
}

function parseClaims(json: string): AccessGrantClaims {
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    throw new RelayProtocolError('Invalid access grant JSON')
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RelayProtocolError('Invalid access grant claims')
  }
  const claims = value as Record<string, unknown>
  if (Object.keys(claims).some((key) => !claimNames.has(key)) || claims.v !== 1) {
    throw new RelayProtocolError('Unsupported access grant claims')
  }
  if (typeof claims.aud !== 'string' || claims.aud.length === 0 || claims.aud.length > 256) {
    throw new RelayProtocolError('Invalid access grant audience')
  }
  if (
    claims.sub !== undefined &&
    (typeof claims.sub !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(claims.sub))
  ) {
    throw new RelayProtocolError('Invalid access grant subject')
  }
  const exp = seconds(claims.exp, 'expiry')
  const nbf = claims.nbf === undefined ? undefined : seconds(claims.nbf, 'start')
  const iat = claims.iat === undefined ? undefined : seconds(claims.iat, 'issue time')
  if ((nbf !== undefined && nbf >= exp) || (iat !== undefined && iat >= exp)) {
    throw new RelayProtocolError('Invalid access grant lifetime')
  }
  return {
    v: 1,
    aud: claims.aud,
    exp,
    ...(nbf === undefined ? {} : { nbf }),
    ...(iat === undefined ? {} : { iat }),
    ...(claims.sub === undefined ? {} : { sub: claims.sub as string }),
  }
}

/** Exact bytes the issuer signs and the relay verifies. */
export function accessGrantSigningInput(payloadSegment: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(accessGrantDomain + payloadSegment)
}

/** Issuer/test helper: base64url(UTF-8 JSON) payload segment. Sign accessGrantSigningInput(result). */
export function encodeAccessGrantPayload(claims: AccessGrantClaims): string {
  const json = JSON.stringify(claims)
  parseClaims(json)
  return base64UrlEncode(new TextEncoder().encode(json))
}

/** Join a payload segment and its 64-byte Ed25519 signature into a bearer grant. */
export function encodeAccessGrant(payloadSegment: string, signature: Uint8Array): string {
  if (signature.byteLength !== 64) throw new RelayProtocolError('Expected an Ed25519 signature')
  const grant = `${payloadSegment}.${base64UrlEncode(signature)}`
  decodeAccessGrant(grant)
  return grant
}

/** Structural decode only. It does not check the signature, audience or validity window. */
export function decodeAccessGrant(grant: string): DecodedAccessGrant {
  if (grant.length > maxAccessGrantBytes || !grantPattern.test(grant)) {
    throw new RelayProtocolError('Malformed access grant')
  }
  const [payloadSegment = '', signatureSegment = ''] = grant.split('.')
  let json: string
  try {
    json = new TextDecoder('utf-8', { fatal: true }).decode(base64UrlDecode(payloadSegment))
  } catch {
    throw new RelayProtocolError('Malformed access grant payload')
  }
  const signature = base64UrlDecode(signatureSegment)
  if (signature.byteLength !== 64) throw new RelayProtocolError('Invalid access grant signature')
  return { claims: parseClaims(json), signingInput: accessGrantSigningInput(payloadSegment), signature }
}

/** Client helper: the WebSocket protocols argument for a grant-protected relay. */
export function accessGrantProtocols(grant: string): [string, string] {
  decodeAccessGrant(grant)
  return [relaySubprotocol, `${accessGrantProtocolPrefix}${grant}`]
}

/** Parse a Sec-WebSocket-Protocol request header. A grant must be accompanied by relaySubprotocol,
 * so the relay always has a non-secret protocol to select and never echoes the bearer grant. */
export function parseOfferedSubprotocols(header: string | null): OfferedSubprotocols {
  if (header === null) return { relay: false, grant: undefined }
  if (header.length > maxAccessGrantBytes + 512)
    throw new RelayProtocolError('Subprotocol header is too large')
  let relay = false
  let grant: string | undefined
  for (const entry of header.split(',')) {
    const value = entry.trim()
    if (value === relaySubprotocol) relay = true
    else if (value.startsWith(accessGrantProtocolPrefix)) {
      if (grant !== undefined) throw new RelayProtocolError('Multiple access grants')
      grant = value.slice(accessGrantProtocolPrefix.length)
    }
  }
  if (grant !== undefined && !relay) throw new RelayProtocolError('Access grant without relay subprotocol')
  return { relay, grant }
}
