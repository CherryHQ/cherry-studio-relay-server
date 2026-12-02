import {
  accessGrantClockSkewSeconds,
  canonicalRelayOrigin,
  decodeAccessGrant,
} from '@cherrystudio/relay-protocol'

/** Enabled only by deployments that require grants, such as the official endpoint. */
export interface AccessGrantPolicy {
  /** Canonical origin the grant's `aud` claim must equal. */
  readonly audience: string
  /** Raw Ed25519 public keys as lowercase hex. More than one allows issuer key rotation. */
  readonly publicKeys: readonly string[]
}

export type AccessGrantRejection =
  'missing' | 'malformed' | 'audience' | 'expired' | 'not_yet_valid' | 'signature'

const maxPublicKeys = 8

export function accessGrantPolicy(audience: string, publicKeys: readonly string[]): AccessGrantPolicy {
  const keys = [...new Set(publicKeys)]
  if (keys.length === 0 || keys.length > maxPublicKeys || keys.some((key) => !/^[a-f0-9]{64}$/.test(key))) {
    throw new Error(`Access grant policy needs 1-${maxPublicKeys} Ed25519 public keys as 64 lowercase hex`)
  }
  return Object.freeze({ audience: canonicalRelayOrigin(audience, true), publicKeys: Object.freeze(keys) })
}

function hexBytes(hex: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(hex.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16))
}

/** Admission-only check: an accepted connection is not re-evaluated when its grant later expires. */
export class AccessGrantVerifier {
  private constructor(
    readonly audience: string,
    private readonly keys: readonly CryptoKey[],
  ) {}

  /** Rejects on an invalid policy or a platform without Ed25519, so grants are never skipped. */
  static async create(policy: AccessGrantPolicy): Promise<AccessGrantVerifier> {
    const checked = accessGrantPolicy(policy.audience, policy.publicKeys)
    const keys = await Promise.all(
      checked.publicKeys.map((key) =>
        crypto.subtle.importKey('raw', hexBytes(key), { name: 'Ed25519' }, false, ['verify']),
      ),
    )
    return new AccessGrantVerifier(checked.audience, keys)
  }

  async verify(grant: string | undefined, nowMs: number): Promise<AccessGrantRejection | undefined> {
    if (grant === undefined) return 'missing'
    let decoded: ReturnType<typeof decodeAccessGrant>
    try {
      decoded = decodeAccessGrant(grant)
    } catch {
      return 'malformed'
    }
    const { claims } = decoded
    const now = Math.floor(nowMs / 1000)
    // Compare canonical origins so `https://relay.example.com/` and the configured origin match.
    let audience: string
    try {
      audience = canonicalRelayOrigin(claims.aud, true)
    } catch {
      return 'audience'
    }
    if (audience !== this.audience) return 'audience'
    if (now >= claims.exp + accessGrantClockSkewSeconds) return 'expired'
    if (claims.nbf !== undefined && now + accessGrantClockSkewSeconds < claims.nbf) return 'not_yet_valid'
    for (const key of this.keys) {
      if (await crypto.subtle.verify({ name: 'Ed25519' }, key, decoded.signature, decoded.signingInput))
        return undefined
    }
    return 'signature'
  }
}
