import {
  bytesToHex,
  type OfferedSubprotocols,
  parseOfferedSubprotocols,
  relaySubprotocol,
  rendezvousPath,
} from '@cherrystudio/relay-protocol'
import { DurableObject } from 'cloudflare:workers'

import { readAccessGrantPolicy, requireAccessGrantPolicy } from '../config.js'
import { AccessGrantVerifier } from '../core/grant.js'
import { logRejection } from '../upgrade-diagnostics.js'
import { type DiagnosticFields, failureDetails } from './diagnostics.js'
import { DurableRelayRuntime } from './runtime.js'

export interface Env {
  RELAY: DurableObjectNamespace<RelayObject>
  RELAY_CONFIG?: string
  /** Mandatory for the official entry point (official.ts). Self-hosted deployments omit both, or set
   * both to opt in to grants. */
  RELAY_GRANT_AUDIENCE?: string
  RELAY_GRANT_PUBLIC_KEYS?: string
}

export interface RelayWorkerOptions {
  /** Official deployment: grants are mandatory and missing configuration fails closed. */
  readonly requireAccessGrant: boolean
}

function validate(request: Request): Response | undefined {
  const url = new URL(request.url)
  if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 })
  if (url.search) return new Response('Query parameters are not accepted', { status: 400 })
  if (url.pathname === '/healthz') return Response.json({ status: 'ok' })
  if (url.pathname === '/readyz') return Response.json({ status: 'ready' })
  if (url.pathname !== rendezvousPath) return new Response('Not found', { status: 404 })
  if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket')
    return new Response('WebSocket required', { status: 426 })
  return undefined
}

function offeredSubprotocols(request: Request): OfferedSubprotocols | Response {
  try {
    return parseOfferedSubprotocols(request.headers.get('sec-websocket-protocol'))
  } catch {
    logRejection('RelayWorker', 400, 'invalid_subprotocol')
    return new Response('Invalid WebSocket subprotocol', { status: 400 })
  }
}

let cachedVerifier: { key: string; verifier: AccessGrantVerifier } | undefined

/** One verifier per isolate and configuration. Only a finished verifier is shared: a promise created
 * by one request must not be awaited by another, so cold concurrent requests each import keys once. */
async function accessGrantVerifier(
  env: Env,
  options: RelayWorkerOptions,
): Promise<AccessGrantVerifier | undefined> {
  const policy = options.requireAccessGrant ? requireAccessGrantPolicy(env) : readAccessGrantPolicy(env)
  if (!policy) return undefined
  const key = `${policy.audience}|${policy.publicKeys.join(',')}`
  if (cachedVerifier?.key === key) return cachedVerifier.verifier
  const verifier = await AccessGrantVerifier.create(policy)
  cachedVerifier = { key, verifier }
  return verifier
}

async function admit(
  request: Request,
  env: Env,
  offered: OfferedSubprotocols,
  options: RelayWorkerOptions,
): Promise<Response> {
  let verifier: AccessGrantVerifier | undefined
  try {
    verifier = await accessGrantVerifier(env, options)
  } catch {
    // Workers have no startup phase to fail, so a bad grant policy fails closed on each upgrade.
    console.error(JSON.stringify({ component: 'RelayWorker', event: 'grant_policy_invalid' }))
    return new Response('Relay access policy misconfigured', { status: 503 })
  }
  // Defense in depth: requireAccessGrantPolicy already threw, but never forward without a verifier.
  if (options.requireAccessGrant && !verifier)
    return new Response('Relay access policy misconfigured', { status: 503 })
  // Cloudflare has no per-isolate upgrade budget; floods of bad grants rely on platform rate limits.
  const rejection = await verifier?.verify(offered.grant, Date.now())
  if (rejection) {
    logRejection('RelayWorker', 401, 'grant_rejected', rejection)
    return new Response('Access grant rejected', { status: 401 })
  }
  // Stable for this deployment, not per HTTP request/user. Existing clients carry their target
  // only after upgrade, so spreading these sockets across arbitrary DOs would break rendezvous.
  return env.RELAY.get(env.RELAY.idFromName('relay-v1')).fetch(request)
}

export function createRelayWorker(options: RelayWorkerOptions) {
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const response = validate(request)
      if (response) return response
      const offered = offeredSubprotocols(request)
      if (offered instanceof Response) return offered
      // Grants are checked here, before any Durable Object work; the object is reachable only via this Worker.
      return admit(request, env, offered, options)
    },
  } satisfies ExportedHandler<Env>
}

/** Self-hosted entry point: the existing open connection flow, unless both grant variables are set. */
export default createRelayWorker({ requireAccessGrant: false })

export class RelayObject extends DurableObject<Env> {
  protected readonly relay: DurableRelayRuntime
  private alarmAt: number | null = null
  private readonly diagnosticBootId = crypto.randomUUID()

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    const overrides: unknown = env.RELAY_CONFIG === undefined ? {} : JSON.parse(env.RELAY_CONFIG)
    if (typeof overrides !== 'object' || overrides === null || Array.isArray(overrides))
      throw new Error('Invalid RELAY_CONFIG')
    this.relay = new DurableRelayRuntime(
      {
        sockets: () => ctx.getWebSockets(),
        now: () => Date.now(),
        randomHex: (bytes) => bytesToHex(crypto.getRandomValues(new Uint8Array(bytes))),
        sha256: async (text) =>
          bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))),
        log: (event, fields) => this.log(event, fields),
      },
      overrides,
    )
    ctx.blockConcurrencyWhile(async () => {
      this.alarmAt = await ctx.storage.getAlarm()
      await this.flush()
    })
  }

  private log(event: string, fields: DiagnosticFields): void {
    console.log(JSON.stringify({ component: 'RelayDO', bootId: this.diagnosticBootId, event, ...fields }))
  }

  async fetch(request: Request): Promise<Response> {
    const response = validate(request)
    if (response) return response
    const offered = offeredSubprotocols(request)
    if (offered instanceof Response) return offered
    const rejected = this.relay.reserveUpgrade()
    if (rejected) {
      await this.flush()
      return new Response('Relay unavailable', { status: rejected })
    }
    const pair = new WebSocketPair()
    this.ctx.acceptWebSocket(pair[1])
    this.relay.open(pair[1])
    await this.flush()
    // Never echo the grant entry; select only the non-secret relay subprotocol when offered.
    return new Response(null, {
      status: 101,
      webSocket: pair[0],
      ...(offered.relay ? { headers: { 'Sec-WebSocket-Protocol': relaySubprotocol } } : {}),
    })
  }

  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    try {
      await this.relay.message(socket, message)
    } finally {
      await this.flush()
    }
  }

  async webSocketClose(socket: WebSocket, code: number, _reason: string, wasClean: boolean): Promise<void> {
    this.relay.closed(socket, { code, wasClean })
    await this.flush()
  }

  async webSocketError(socket: WebSocket): Promise<void> {
    this.relay.closed(socket, { error: true })
    await this.flush()
  }

  async alarm(): Promise<void> {
    this.alarmAt = null
    this.relay.tick()
    await this.flush()
  }

  private async flush(): Promise<void> {
    let phase = 'checkpoint'
    try {
      this.relay.checkpoint()
      const deadline = this.relay.nextDeadline
      // Keep an already-earlier alarm. ACKs don't rewrite storage on every frame; a harmless
      // final alarm may wake once, then an idle listener/ready session has no recurring timer.
      if (deadline !== undefined && (this.alarmAt === null || deadline < this.alarmAt)) {
        phase = 'alarm'
        this.alarmAt = Math.max(Date.now() + 1, deadline)
        await this.ctx.storage.setAlarm(this.alarmAt)
      }
    } catch (error) {
      this.log('flush_failed', {
        ownerEpoch: this.relay.ownerEpoch,
        phase,
        ...this.relay.getStats(),
        ...failureDetails(error),
      })
      // Never keep using sockets after a failed checkpoint; reconnect with a fresh Noise stream.
      this.ctx.abort('Relay checkpoint failed')
    }
  }
}
