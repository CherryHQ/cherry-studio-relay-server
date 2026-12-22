import { type RuntimeConfig, runtimeConfig } from '../config.js'

// A mounted capacity file can only change admission limits, never grant or TLS settings.
export function withCapacity(config: RuntimeConfig, input: unknown) {
  if (
    !input ||
    typeof input !== 'object' ||
    !('maxTargets' in input) ||
    !('maxConnections' in input) ||
    typeof input.maxTargets !== 'number' ||
    typeof input.maxConnections !== 'number' ||
    Object.keys(input).length !== 2 ||
    input.maxTargets > input.maxConnections
  ) {
    throw new Error('Invalid relay capacity file')
  }
  return runtimeConfig({ ...config, maxTargets: input.maxTargets, maxConnections: input.maxConnections })
}
