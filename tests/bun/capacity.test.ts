import { expect, test } from 'bun:test'

import { withCapacity } from '../../src/bun/capacity.js'
import { runtimeConfig } from '../../src/config.js'

test('mounted limits only override target and connection capacity', () => {
  const config = runtimeConfig({ maxSessions: 23 })
  const limits = { maxTargets: 1024, maxConnections: 2048 }
  expect(withCapacity(config, limits)).toEqual({ ...config, ...limits })
  for (const bad of [
    null,
    {},
    { ...limits, maxTargets: 0 },
    { ...limits, maxConnections: 512 },
    { ...limits, maxTargets: 1.5 },
    { ...limits, maxSessions: 100 },
  ])
    expect(() => withCapacity(config, bad)).toThrow()
})
