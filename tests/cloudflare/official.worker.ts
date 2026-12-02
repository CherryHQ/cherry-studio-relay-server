import official from '../../src/cloudflare/official.js'
import type { Env } from '../../src/cloudflare/worker.js'

export { RelayObject } from './native.worker.js'

/** Test-only wrapper around the official entry point; adds the same stats route as native.worker. */
export default {
  fetch(request: Request, env: Env) {
    if (new URL(request.url).pathname === '/__test/stats')
      return env.RELAY.get(env.RELAY.idFromName('relay-v1')).fetch(request)
    return official.fetch(request, env)
  },
}
