/** Product-neutral authorization. Implementations must never retain or log the credential. */
export interface AdmissionRequest {
  readonly credential: string
  readonly action: 'listen' | 'connect' | 'attach'
  readonly targetId: string
  readonly sessionId?: string
}

export interface AdmissionLease {
  /** Stable opaque quota identity, not a token/session identifier or personal information. */
  readonly subject: string
  /** Unix milliseconds. Applies to the entire connection, including idle listeners. */
  readonly expiresAt: number
}

export interface AdmissionPolicy {
  /** Changes invalidate restored connections authorized under an older policy. */
  readonly scope: string
  readonly maxConnectionsPerSubject: number
  authorize(request: AdmissionRequest, signal: AbortSignal): Promise<AdmissionLease>
}

export const maxAdmissionLeaseMs = 24 * 60 * 60 * 1000

export function validLease(value: unknown): value is AdmissionLease {
  if (typeof value !== 'object' || value === null) return false
  const lease = value as Partial<AdmissionLease>
  return (
    typeof lease.subject === 'string' &&
    /^[a-zA-Z0-9:._-]{1,128}$/.test(lease.subject) &&
    typeof lease.expiresAt === 'number' &&
    Number.isSafeInteger(lease.expiresAt) &&
    lease.expiresAt > 0
  )
}

export function validNewLease(value: unknown, now: number): value is AdmissionLease {
  return validLease(value) && value.expiresAt > now && value.expiresAt <= now + maxAdmissionLeaseMs
}
