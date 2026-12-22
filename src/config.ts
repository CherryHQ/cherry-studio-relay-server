import {
  defaultRelayLimits,
  frameHeaderBytes,
  type RelayLimits,
  validateRelayLimits,
} from '@cherrystudio/relay-protocol'

import { type AccessGrantPolicy, accessGrantPolicy } from './core/grant.js'

export interface RuntimeConfig {
  readonly limits: RelayLimits
  readonly maxConnections: number
  readonly maxTargets: number
  readonly maxSessions: number
  readonly maxSessionsPerTarget: number
  readonly maxSocketBufferBytes: number
  readonly maxTotalBufferBytes: number
  readonly maxQueueItems: number
  readonly connectionsPerSecond: number
  readonly framesPerSecond: number
  readonly totalFramesPerSecond: number
  readonly bytesPerSecond: number
  readonly totalBytesPerSecond: number
  readonly handshakeMs: number
  readonly rendezvousMs: number
  readonly stallMs: number
  readonly closeGraceMs: number
  readonly drainMs: number
  /** On shutdown, keep serving this long after readiness fails so the load balancer can move on. */
  readonly drainDelayMs: number
  /** How long a peer replica may take to answer before it counts as absent. */
  readonly peerTimeoutMs: number
}

/** Settings for which zero means "off". */
const mayBeZero = new Set(['drainDelayMs'])

export const defaultRuntimeConfig: Readonly<RuntimeConfig> = Object.freeze({
  limits: defaultRelayLimits,
  maxConnections: 512,
  maxTargets: 128,
  maxSessions: 128,
  maxSessionsPerTarget: 8,
  maxSocketBufferBytes: 1024 * 1024,
  maxTotalBufferBytes: 16 * 1024 * 1024,
  maxQueueItems: 1024,
  connectionsPerSecond: 100,
  framesPerSecond: 4096,
  totalFramesPerSecond: 32_768,
  bytesPerSecond: 8 * 1024 * 1024,
  totalBytesPerSecond: 32 * 1024 * 1024,
  handshakeMs: 5000,
  rendezvousMs: 15_000,
  stallMs: 15_000,
  closeGraceMs: 1000,
  drainMs: 10_000,
  drainDelayMs: 0,
  peerTimeoutMs: 1000,
})

export function runtimeConfig(overrides: Partial<RuntimeConfig> = {}): Readonly<RuntimeConfig> {
  const result = {
    ...defaultRuntimeConfig,
    ...overrides,
    limits: validateRelayLimits(overrides.limits ?? defaultRelayLimits),
  }
  for (const [key, value] of Object.entries(result)) {
    if (
      key !== 'limits' &&
      (!Number.isSafeInteger(value) ||
        (value as number) < (mayBeZero.has(key) ? 0 : 1) ||
        (value as number) > 2 ** 31 - 1)
    ) {
      throw new Error(`Invalid runtime configuration: ${key}`)
    }
  }
  if (
    result.maxSocketBufferBytes < Math.max(result.limits.maxFrameBytes + frameHeaderBytes + 10, 4096) ||
    result.maxTotalBufferBytes < result.maxSocketBufferBytes
  ) {
    throw new Error('Buffer budgets must accommodate a frame and control messages')
  }
  if (
    result.bytesPerSecond < result.limits.maxFrameBytes + frameHeaderBytes ||
    result.totalBytesPerSecond < result.bytesPerSecond
  ) {
    throw new Error('Byte rate must accommodate a frame')
  }
  return Object.freeze(result)
}

/** Grants are required only when both variables are set; self-hosted relays leave both unset.
 * Blank values count as unset, as for the TLS variables. Setting just one is a configuration
 * error, never a silent fallback to open admission. */
export function readAccessGrantPolicy(env: {
  readonly RELAY_GRANT_AUDIENCE?: string | undefined
  readonly RELAY_GRANT_PUBLIC_KEYS?: string | undefined
}): AccessGrantPolicy | undefined {
  const audience = env.RELAY_GRANT_AUDIENCE?.trim() || undefined
  const keys = env.RELAY_GRANT_PUBLIC_KEYS?.trim() || undefined
  if (audience === undefined && keys === undefined) return undefined
  if (!audience || !keys) throw new Error('Configure both RELAY_GRANT_AUDIENCE and RELAY_GRANT_PUBLIC_KEYS')
  return accessGrantPolicy(
    audience,
    keys.split(',').map((key) => key.trim()),
  )
}

/** Official deployments: both variables are mandatory. Missing or blank values are a configuration
 * error, so an official entry point can never fall back to accepting unauthenticated connections. */
export function requireAccessGrantPolicy(env: {
  readonly RELAY_GRANT_AUDIENCE?: string | undefined
  readonly RELAY_GRANT_PUBLIC_KEYS?: string | undefined
}): AccessGrantPolicy {
  const policy = readAccessGrantPolicy(env)
  if (!policy) {
    throw new Error('The official relay requires RELAY_GRANT_AUDIENCE and RELAY_GRANT_PUBLIC_KEYS')
  }
  return policy
}

/** Environment parsing stays outside the portable session code. No implicit platform globals. */
export function readEnvironment(env: Record<string, string | undefined>) {
  const number = (name: string, fallback: number, min = 1, max = 2 ** 31 - 1): number => {
    const value = env[name]
    if (value === undefined) return fallback
    if (
      !/^\d+$/.test(value) ||
      !Number.isSafeInteger(Number(value)) ||
      Number(value) < min ||
      Number(value) > max
    )
      throw new Error(`Invalid ${name}`)
    return Number(value)
  }
  const overrides: Record<string, number> = {}
  for (const [key, value] of Object.entries(defaultRuntimeConfig)) {
    if (typeof value !== 'number') continue
    const name = `RELAY_${key.replace(/[A-Z]/g, (char) => `_${char}`).toUpperCase()}`
    overrides[key] = number(name, value, mayBeZero.has(key) ? 0 : 1)
  }
  const hostname = env.RELAY_HOST ?? '127.0.0.1'
  if (!hostname || /[\s/]/.test(hostname)) throw new Error('Invalid RELAY_HOST')
  const peerHost = env.RELAY_PEER_HOST?.trim() || undefined
  if (peerHost && /[\s/:]/.test(peerHost)) throw new Error('Invalid RELAY_PEER_HOST')
  const certFile = env.RELAY_TLS_CERT
  const keyFile = env.RELAY_TLS_KEY
  if (Boolean(certFile) !== Boolean(keyFile))
    throw new Error('Configure both RELAY_TLS_CERT and RELAY_TLS_KEY')
  return {
    hostname,
    port: number('RELAY_PORT', 8787, 0, 65535),
    certFile,
    keyFile,
    config: runtimeConfig(overrides),
    accessGrant: readAccessGrantPolicy(env),
    /** Set only when several replicas share one public address. */
    peers: peerHost ? { host: peerHost, port: number('RELAY_PEER_PORT', 8788, 1, 65535) } : undefined,
  }
}
