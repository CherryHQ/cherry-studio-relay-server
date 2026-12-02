import { createRelayWorker } from './worker.js'

/** Official Cherry Relay entry point (wrangler `--env official`). Every WebSocket upgrade needs a
 * valid access grant: missing or blank RELAY_GRANT_AUDIENCE / RELAY_GRANT_PUBLIC_KEYS answer 503,
 * and a missing or invalid grant answers 401, in both cases without opening a socket. */
export default createRelayWorker({ requireAccessGrant: true })
export { RelayObject } from './worker.js'
