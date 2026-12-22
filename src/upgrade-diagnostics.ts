import { RateBudget } from './core/forwarding.js'
import type { AccessGrantRejection } from './core/grant.js'

type Rejection =
  'invalid_subprotocol' | 'rate_limit' | 'draining' | 'capacity' | 'upgrade_failed' | 'grant_rejected'

// Invalid requests can arrive before admission control. Bound log volume per process/isolate.
const budget = new RateBudget(10, 0)
let suppressed = 0
export function logRejection(
  component: 'RelayBun' | 'RelayWorker',
  httpStatus: number,
  reason: Rejection,
  cause?: AccessGrantRejection,
): void {
  if (!budget.take(1, Date.now())) {
    suppressed++
    return
  }
  console.warn(
    JSON.stringify({ component, event: 'upgrade_rejected', httpStatus, reason, cause, suppressed }),
  )
  suppressed = 0
}
