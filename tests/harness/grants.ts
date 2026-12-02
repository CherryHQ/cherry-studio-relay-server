import {
  type AccessGrantClaims,
  accessGrantSigningInput,
  bytesToHex,
  encodeAccessGrant,
  encodeAccessGrantPayload,
} from '@cherrystudio/relay-protocol'

/** Test-only stand-in for the official grant issuer. */
export async function grantIssuer(audience: string) {
  const keys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ])) as unknown as CryptoKeyPair
  const publicKey = bytesToHex(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey)))
  const now = () => Math.floor(Date.now() / 1000)
  return {
    publicKey,
    async issue(claims: Partial<AccessGrantClaims> = {}): Promise<string> {
      const payload = encodeAccessGrantPayload({ v: 1, aud: audience, exp: now() + 300, ...claims })
      const signature = await crypto.subtle.sign(
        { name: 'Ed25519' },
        keys.privateKey,
        accessGrantSigningInput(payload),
      )
      return encodeAccessGrant(payload, new Uint8Array(signature))
    },
  }
}
