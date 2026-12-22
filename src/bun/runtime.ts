import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

import {
  type ClientControl,
  type CloseReason,
  frameHeaderBytes,
  maxRendezvousBytes,
  type OfferedSubprotocols,
  parseClientControl,
  parseOfferedSubprotocols,
  parseRelayProbe,
  type RelayProbe,
  type RelayRole,
  relaySubprotocol,
  rendezvousPath,
  type ServerControl,
  targetKeyDomain,
} from '@cherrystudio/relay-protocol'
import type { Server, ServerWebSocket, TLSOptions, WebSocketHandler } from 'bun'

import { type RuntimeConfig, runtimeConfig } from '../config.js'
import { BufferBudget, BufferedSender, RateBudget } from '../core/forwarding.js'
import type { AccessGrantVerifier } from '../core/grant.js'
import type { RelayPeer } from '../core/ports.js'
import { RelaySession } from '../core/session.js'
import { logRejection } from '../upgrade-diagnostics.js'
import {
  type ClusterOptions,
  parsePeerQuery,
  PeerDirectory,
  PeerLink,
  peerLocatePath,
  type PeerQuery,
} from './peers.js'

interface Target {
  readonly id: string
  listener: Connection | undefined
  readonly sessions: Set<SessionRecord>
}

interface SessionRecord {
  readonly target: Target
  readonly session: RelaySession
  ticket: string | undefined
}

type ConnectionState =
  | { kind: 'new' }
  | { kind: 'listener'; target: Target; probe?: { nonce: string; deadline: number } }
  | { kind: 'data'; record: SessionRecord; role: RelayRole }
  /** Asking the other replicas who owns this target or session. */
  | { kind: 'routing' }
  /** Carried to the replica that owns the session. */
  | { kind: 'proxy'; link: PeerLink }
  | { kind: 'closing' }

interface Connection {
  readonly id: string
  readonly startedAt: number
  socket: ServerWebSocket<SocketData> | undefined
  sender: BufferedSender | undefined
  state: ConnectionState
  deadline: number
  readonly frames: RateBudget
  readonly bytes: RateBudget
  /** Arrived from another replica: resolve locally or fail, never route again. */
  readonly internal: boolean
  grant: string | undefined
}

interface Claim {
  readonly connection: Connection
  yielded: boolean
}

interface SocketData {
  readonly connection: Connection
}

export interface BunRelayOptions {
  readonly hostname?: string
  readonly port?: number
  readonly tls?: TLSOptions
  readonly config?: Partial<RuntimeConfig>
  /** Official endpoint only: every upgrade needs a valid grant. Omit for self-hosted admission. */
  readonly accessGrant?: AccessGrantVerifier
  /** Omit for a single replica. */
  readonly cluster?: ClusterOptions
}

function targetIdOf(hostKey: string): string {
  return createHash('sha256').update(targetKeyDomain).update(hostKey).digest('hex')
}

export class BunRelayRuntime {
  readonly config: Readonly<RuntimeConfig>
  readonly ownerEpoch = randomBytes(16).toString('hex')
  readonly server: Server<SocketData>
  readonly peerServer: Server<SocketData> | undefined
  private readonly connections = new Set<Connection>()
  private readonly targets = new Map<string, Target>()
  private readonly sessions = new Map<string, SessionRecord>()
  private readonly bufferBudget: BufferBudget
  private readonly claims = new Map<string, Claim>()
  private readonly directory: PeerDirectory | undefined
  private readonly upgrades: RateBudget
  private readonly incomingBytes: RateBudget
  private readonly incomingFrames: RateBudget
  private readonly ticker: ReturnType<typeof setInterval>
  private readonly accessGrant: AccessGrantVerifier | undefined
  /** Shutdown has begun: not ready, but still serving until the load balancer stops sending traffic. */
  private leaving = false
  private releasing = false
  private draining = false
  private stopping: Promise<void> | undefined
  private onDrained: (() => void) | undefined
  private acceptedConnections = 0
  private rejectedConnections = 0
  private protocolErrors = 0
  private rateRejections = 0
  private grantRejections = 0
  private routedConnections = 0
  private sessionsCreated = 0
  private sessionsClosed = 0
  private receivedBytes = 0n
  private sentBinaryBytes = 0n

  constructor(options: BunRelayOptions = {}) {
    this.config = runtimeConfig(options.config)
    this.accessGrant = options.accessGrant
    this.bufferBudget = new BufferBudget(this.config.maxTotalBufferBytes)
    const now = performance.now()
    this.upgrades = new RateBudget(this.config.connectionsPerSecond, now)
    this.incomingBytes = new RateBudget(this.config.totalBytesPerSecond, now)
    this.incomingFrames = new RateBudget(this.config.totalFramesPerSecond, now)
    const websocket: WebSocketHandler<SocketData> = {
      perMessageDeflate: false,
      maxPayloadLength: Math.max(maxRendezvousBytes, this.config.limits.maxFrameBytes + frameHeaderBytes),
      backpressureLimit: this.config.maxSocketBufferBytes,
      closeOnBackpressureLimit: true,
      idleTimeout: 120,
      sendPings: true,
      open: (socket) => this.open(socket),
      message: (socket, message) => this.message(socket.data.connection, message),
      drain: (socket) => {
        const connection = socket.data.connection
        if (connection.state.kind !== 'closing' && !connection.sender?.drain())
          this.close(connection, 'RESOURCE_EXHAUSTED')
      },
      close: (socket, code) => {
        this.close(socket.data.connection, 'RELAY_UNAVAILABLE', undefined, { code })
        this.forget(socket.data.connection)
      },
      error: (_error, socket) => {
        if (socket) this.close(socket.data.connection, 'RELAY_UNAVAILABLE', undefined, { error: true })
      },
    }
    this.server = Bun.serve<SocketData>({
      hostname: options.hostname ?? '127.0.0.1',
      port: options.port ?? 8787,
      ...(options.tls ? { tls: options.tls } : {}),
      maxRequestBodySize: maxRendezvousBytes,
      idleTimeout: 10,
      fetch: (request, server) => {
        const url = new URL(request.url)
        if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 })
        if (url.search) return new Response('Query parameters are not accepted', { status: 400 })
        if (url.pathname === '/healthz') return Response.json({ status: 'ok' })
        if (url.pathname === '/readyz') {
          const status = this.leaving
            ? 'draining'
            : this.directory && !this.directory.ready
              ? 'starting'
              : 'ready'
          return Response.json({ status }, { status: status === 'ready' ? 200 : 503 })
        }
        if (url.pathname !== rendezvousPath) return new Response('Not found', { status: 404 })
        if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket')
          return new Response('WebSocket required', { status: 426 })
        let offered: OfferedSubprotocols
        try {
          offered = parseOfferedSubprotocols(request.headers.get('sec-websocket-protocol'))
        } catch {
          logRejection('RelayBun', 400, 'invalid_subprotocol')
          return new Response('Invalid WebSocket subprotocol', { status: 400 })
        }
        const unavailable = this.unavailable()
        if (unavailable) return unavailable
        // Spend the upgrade budget before signature work so floods of bad grants stay bounded.
        if (!this.upgrades.take(1, performance.now())) {
          this.rejectedConnections++
          logRejection('RelayBun', 429, 'rate_limit')
          return new Response('Connection rate exceeded', { status: 429 })
        }
        if (!this.accessGrant) return this.upgrade(request, server, offered)
        return this.accessGrant.verify(offered.grant, Date.now()).then((rejection) => {
          if (!rejection) return this.upgrade(request, server, offered)
          this.grantRejections++
          logRejection('RelayBun', 401, 'grant_rejected', rejection)
          return new Response('Access grant rejected', { status: 401 })
        })
      },
      websocket,
    })
    if (options.cluster) {
      this.directory = new PeerDirectory(
        options.cluster.discover,
        this.config.peerTimeoutMs,
        (event, fields) => console.log(JSON.stringify({ component: 'RelayBun', event, ...fields })),
      )
      this.peerServer = Bun.serve<SocketData>({
        hostname: options.cluster.hostname ?? '127.0.0.1',
        port: options.cluster.port,
        maxRequestBodySize: maxRendezvousBytes,
        idleTimeout: 10,
        fetch: (request, server) => this.peerRequest(request, server),
        websocket,
      })
    }
    this.ticker = setInterval(
      () => this.tick(),
      Math.max(
        1,
        Math.min(50, this.config.handshakeMs / 4, this.config.rendezvousMs / 4, this.config.stallMs / 4),
      ),
    )
    this.ticker.unref()
  }

  /** Another replica asking who owns something, or handing over a client that belongs here. */
  private async peerRequest(request: Request, server: Server<SocketData>): Promise<Response | undefined> {
    const { pathname } = new URL(request.url)
    let grant: string | undefined
    let query: PeerQuery | undefined
    try {
      if (request.method === 'POST' && pathname === peerLocatePath) {
        grant = request.headers.get('authorization')?.replace(/^Bearer /, '')
        query = parsePeerQuery(await request.json())
      } else if (request.method === 'GET' && pathname === rendezvousPath)
        grant = parseOfferedSubprotocols(request.headers.get('sec-websocket-protocol')).grant
      else return new Response('Not found', { status: 404 })
    } catch {
      return new Response('Invalid peer request', { status: 400 })
    }
    if (this.accessGrant && (await this.accessGrant.verify(grant, Date.now()))) {
      this.grantRejections++
      return new Response('Access grant rejected', { status: 401 })
    }
    if (query) return Response.json({ found: this.answer(query) })
    return this.upgrade(request, server, { relay: true, grant: undefined }, true)
  }

  private answer(query: PeerQuery): boolean {
    if (query.kind === 'session')
      return query.ownerEpoch === this.ownerEpoch && this.sessions.has(query.sessionId)
    const listener = this.targets.get(query.targetId)?.listener
    if (query.kind === 'target') return listener !== undefined
    if (listener) {
      this.probe(listener)
      return true
    }
    const claim = this.claims.get(query.targetId)
    if (!claim || query.claimant === this.ownerEpoch) return false
    // Two replicas are claiming at once. The lower epoch wins, and the loser must know it lost even
    // if it already received a "no" from the winner.
    if (this.ownerEpoch < query.claimant) return true
    claim.yielded = true
    return false
  }

  private probe(listener: Connection): void {
    // Native pongs can outlive the desktop handler. Retries share one application deadline.
    if (listener.state.kind !== 'listener' || listener.state.probe) return
    const nonce = randomBytes(16).toString('hex')
    listener.state.probe = { nonce, deadline: performance.now() + this.config.stallMs }
    this.control(listener, { v: 1, type: 'probe', nonce })
  }

  private unavailable(): Response | undefined {
    if (!this.draining && this.connections.size < this.config.maxConnections) return undefined
    this.rejectedConnections++
    logRejection('RelayBun', 503, this.draining ? 'draining' : 'capacity')
    return new Response('Relay unavailable', { status: 503 })
  }

  private upgrade(
    request: Request,
    server: Server<SocketData>,
    offered: OfferedSubprotocols,
    internal = false,
  ): Response | undefined {
    // Recheck after grant verification awaited: draining or capacity may have changed meanwhile.
    const unavailable = this.unavailable()
    if (unavailable) return unavailable
    const time = performance.now()
    // Reserve before upgrade, not in open(): concurrent pending upgrades count toward the cap.
    const connection: Connection = {
      id: randomBytes(8).toString('hex'),
      startedAt: time,
      socket: undefined,
      sender: undefined,
      state: { kind: 'new' },
      deadline: time + this.config.handshakeMs,
      frames: new RateBudget(this.config.framesPerSecond, time),
      bytes: new RateBudget(this.config.bytesPerSecond, time),
      internal,
      // Kept only until routing is decided, so the owning replica can verify it too.
      grant: this.directory && !internal ? offered.grant : undefined,
    }
    this.connections.add(connection)
    // Select explicitly: Bun otherwise echoes the first offered entry, which may be the bearer grant.
    const headers = offered.relay ? { 'Sec-WebSocket-Protocol': relaySubprotocol } : undefined
    if (server.upgrade(request, { data: { connection }, ...(headers ? { headers } : {}) })) {
      this.acceptedConnections++
      return undefined
    }
    this.connections.delete(connection)
    logRejection('RelayBun', 400, 'upgrade_failed')
    return new Response('Upgrade failed', { status: 400 })
  }

  private open(socket: ServerWebSocket<SocketData>): void {
    const connection = socket.data.connection
    if (!this.connections.has(connection) || connection.state.kind !== 'new' || this.draining) {
      socket.terminate()
      this.forget(connection)
      return
    }
    connection.socket = socket
    this.log(connection, 'socket_opened')
    connection.sender = new BufferedSender(
      {
        get bufferedAmount() {
          return socket.getBufferedAmount()
        },
        send: (data) => socket.send(data, false),
      },
      this.bufferBudget,
      this.config.maxSocketBufferBytes,
      this.config.maxQueueItems,
    )
  }

  private peer(connection: Connection): RelayPeer {
    return {
      send: (data, onSent) => {
        if (connection.state.kind === 'closing') return false
        const binaryBytes = typeof data === 'string' ? 0 : data.byteLength
        return (
          connection.sender?.send(data, () => {
            this.sentBinaryBytes += BigInt(binaryBytes)
            onSent?.()
          }) ?? false
        )
      },
      close: (reason) => this.close(connection, reason),
    }
  }

  private control(connection: Connection, message: ServerControl | RelayProbe): boolean {
    if (this.peer(connection).send(JSON.stringify(message))) return true
    this.close(connection, 'RESOURCE_EXHAUSTED')
    return false
  }

  private message(connection: Connection, message: string | Uint8Array): void {
    if (connection.state.kind === 'closing') return
    const now = performance.now()
    const size = typeof message === 'string' ? Buffer.byteLength(message) : message.byteLength
    if (
      !connection.frames.take(1, now) ||
      !this.incomingFrames.take(1, now) ||
      !connection.bytes.take(size, now) ||
      !this.incomingBytes.take(size, now)
    ) {
      this.rateRejections++
      this.close(connection, 'RESOURCE_EXHAUSTED')
      return
    }
    this.receivedBytes += BigInt(size)
    if (connection.state.kind === 'proxy') {
      if (!connection.state.link.send(message)) this.close(connection, 'RESOURCE_EXHAUSTED')
      return
    }
    try {
      if (typeof message !== 'string') {
        if (connection.state.kind !== 'data') throw new Error('Unexpected binary message')
        connection.state.record.session.receive(connection.state.role, message, now)
        return
      }
      if (connection.state.kind === 'listener' && connection.state.probe) {
        const { nonce, deadline } = connection.state.probe
        if (now >= deadline) {
          this.close(connection, 'STALLED')
          return
        }
        const receipt = parseRelayProbe(message)
        if (receipt) {
          if (receipt.type !== 'probe_ack' || receipt.nonce !== nonce)
            throw new Error('Invalid listener receipt')
          delete connection.state.probe
          return
        }
      }
      const control = parseClientControl(message)
      if (connection.state.kind === 'new') {
        if (now >= connection.deadline || this.draining) {
          this.close(connection, 'CANCELLED')
          return
        }
        if (!this.route(connection, control, now)) this.admit(connection, control, now)
      } else if (connection.state.kind === 'listener' && control.type === 'cancel') {
        const record = this.sessions.get(control.sessionId)
        // A remote close/expiry can win the race with the desktop's cancel message.
        if (!record) return
        if (record.target !== connection.state.target) throw new Error('Wrong target')
        record.session.close('CANCELLED')
      } else if (connection.state.kind === 'data' && control.type === 'start') {
        const { session } = connection.state.record
        if (control.sessionId !== session.selection.sessionId || control.ownerEpoch !== this.ownerEpoch)
          throw new Error('Wrong session')
        session.start(connection.state.role, now)
      } else throw new Error('Unexpected control message')
    } catch {
      this.protocolErrors++
      this.close(connection, 'PROTOCOL_ERROR')
    }
  }

  /** Asks the other replicas when this one cannot answer alone. False means admit() decides now. */
  private route(connection: Connection, message: ClientControl, now: number): boolean {
    const { directory } = this
    const { grant } = connection
    connection.grant = undefined
    if (!directory || connection.internal) return false
    let query: PeerQuery
    let claim: Claim | undefined
    if (message.type === 'listen') {
      const id = targetIdOf(message.hostKey)
      if (this.releasing) {
        this.close(connection, 'RELAY_UNAVAILABLE')
        return true
      }
      if (this.targets.get(id)?.listener) return false
      if (this.claims.has(id)) {
        this.close(connection, 'RESOURCE_EXHAUSTED', 'TARGET_BUSY')
        return true
      }
      claim = { connection, yielded: false }
      this.claims.set(id, claim)
      query = { kind: 'claim', targetId: id, claimant: this.ownerEpoch }
    } else if (message.type === 'connect') {
      if (this.targets.get(message.targetId)?.listener) return false
      query = { kind: 'target', targetId: message.targetId }
    } else if (message.type === 'attach') {
      if (message.ownerEpoch === this.ownerEpoch) return false
      query = { kind: 'session', sessionId: message.sessionId, ownerEpoch: message.ownerEpoch }
    } else return false

    connection.state = { kind: 'routing' }
    connection.deadline = now + this.config.peerTimeoutMs + this.config.handshakeMs
    void directory.find(query, grant).then((peer) => {
      if (claim && query.kind === 'claim') this.claims.delete(query.targetId)
      if (connection.state.kind !== 'routing') return
      if (claim && (peer || claim.yielded || this.releasing)) {
        const busy = !this.releasing
        if (busy) this.log(connection, 'listener_rejected', { reason: 'TARGET_BUSY', scope: 'peer' })
        this.close(
          connection,
          busy ? 'RESOURCE_EXHAUSTED' : 'RELAY_UNAVAILABLE',
          busy ? 'TARGET_BUSY' : 'RELAY_UNAVAILABLE',
        )
      } else if (peer) this.proxy(connection, peer, grant, message)
      else {
        // Nobody else owns it. The local answer may have changed while asking.
        connection.state = { kind: 'new' }
        if (this.draining) this.close(connection, 'CANCELLED')
        else this.admit(connection, message, performance.now())
      }
    })
    return true
  }

  private proxy(
    connection: Connection,
    peer: string,
    grant: string | undefined,
    message: ClientControl,
  ): void {
    const link = new PeerLink(
      peer,
      grant,
      JSON.stringify(message),
      {
        message: (data) => {
          if (!this.peer(connection).send(data)) this.close(connection, 'RESOURCE_EXHAUSTED')
        },
        close: (code, detail) => {
          // The reason picks the close code; the detail carries the owner's exact text to the client.
          const reason = code === 1000 ? 'NORMAL' : code === 1002 ? 'PROTOCOL_ERROR' : 'RELAY_UNAVAILABLE'
          this.close(connection, reason, /^[A-Z_]{1,64}$/.test(detail) ? detail : reason)
        },
      },
      this.bufferBudget,
      this.config.maxSocketBufferBytes,
      performance.now(),
    )
    connection.state = { kind: 'proxy', link }
    this.routedConnections++
    this.log(connection, 'connection_routed', {
      peer,
      request: message.type,
      ownerSessionId: message.type === 'attach' ? message.sessionId : undefined,
    })
  }

  private admit(connection: Connection, message: ClientControl, now: number): void {
    // Listeners always stay on the replica that accepted them, so a peer never hands one over.
    if (message.type === 'listen' && !connection.internal) {
      const id = targetIdOf(message.hostKey)
      const existing = this.targets.get(id)
      const listener = existing?.listener
      if (listener) {
        this.probe(listener)
        this.log(connection, 'listener_rejected', { reason: 'TARGET_BUSY', activeConnectionId: listener.id })
        this.close(connection, 'RESOURCE_EXHAUSTED', 'TARGET_BUSY')
        return
      }
      if (!existing && this.targets.size >= this.config.maxTargets) {
        this.close(connection, 'RESOURCE_EXHAUSTED')
        return
      }
      const target = existing ?? { id, listener: undefined, sessions: new Set<SessionRecord>() }
      target.listener = connection
      this.targets.set(id, target)
      connection.state = { kind: 'listener', target }
      this.log(connection, 'listener_admitted')
      this.control(connection, { v: 1, type: 'listening', targetId: id, ownerEpoch: this.ownerEpoch })
    } else if (message.type === 'connect') {
      const target = this.targets.get(message.targetId)
      if (!target?.listener) {
        this.close(connection, 'RELAY_UNAVAILABLE', 'TARGET_OFFLINE')
        return
      }
      if (
        this.sessions.size >= this.config.maxSessions ||
        target.sessions.size >= this.config.maxSessionsPerTarget
      ) {
        this.close(connection, 'RESOURCE_EXHAUSTED')
        return
      }
      const selection = {
        sessionId: randomBytes(16).toString('hex'),
        ownerEpoch: this.ownerEpoch,
        limits: this.config.limits,
      }
      const ticket = randomBytes(32).toString('hex')
      const session = new RelaySession(
        selection,
        now + this.config.rendezvousMs,
        this.peer(connection),
        this.config.stallMs,
        (reason) => this.sessionClosed(record, reason),
      )
      const record: SessionRecord = { target, session, ticket }
      this.sessions.set(selection.sessionId, record)
      target.sessions.add(record)
      this.sessionsCreated++
      connection.state = { kind: 'data', record, role: 'app' }
      this.log(connection, 'session_offered')
      if (
        !this.control(connection, {
          v: 1,
          type: 'pending',
          ...selection,
          expiresInMs: this.config.rendezvousMs,
        })
      )
        return
      this.control(target.listener, {
        v: 1,
        type: 'offer',
        ...selection,
        ticket,
        expiresInMs: this.config.rendezvousMs,
      })
    } else if (message.type === 'attach') {
      const record = this.sessions.get(message.sessionId)
      if (
        !record ||
        message.ownerEpoch !== this.ownerEpoch ||
        record.session.state !== 'waiting' ||
        now >= record.session.expiresAt ||
        !record.ticket ||
        !timingSafeEqual(Buffer.from(message.ticket), Buffer.from(record.ticket))
      ) {
        this.close(connection, 'PROTOCOL_ERROR', 'INVALID_TICKET')
        return
      }
      record.ticket = undefined // Consume atomically before accepting this role, even if the next send fails.
      record.session.attach(this.peer(connection), now)
      connection.state = { kind: 'data', record, role: 'desktop' }
      this.log(connection, 'session_attached')
      this.control(connection, {
        v: 1,
        type: 'pending',
        ...record.session.selection,
        expiresInMs: Math.max(1, Math.ceil(record.session.expiresAt - now)),
      })
    } else throw new Error('Expected initial rendezvous message')
  }

  private sessionClosed(record: SessionRecord, reason: CloseReason): void {
    const id = record.session.selection.sessionId
    if (this.sessions.get(id) !== record) return
    this.sessions.delete(id)
    record.ticket = undefined
    record.target.sessions.delete(record)
    this.sessionsClosed++
    if (record.target.listener)
      this.control(record.target.listener, { v: 1, type: 'session_closed', sessionId: id, reason })
    this.dropTarget(record.target)
    this.checkDrained()
  }

  /** Sessions owned here plus clients this replica carries for another owner. */
  private busy(): boolean {
    if (this.sessions.size) return true
    for (const { state } of this.connections) if (state.kind === 'proxy') return true
    return false
  }

  private checkDrained(): void {
    if (this.onDrained && !this.busy()) this.onDrained()
  }

  private dropTarget(target: Target): void {
    if (!target.listener && !target.sessions.size && this.targets.get(target.id) === target)
      this.targets.delete(target.id)
  }

  private log(
    connection: Connection,
    event: string,
    fields: Record<string, string | number | undefined> = {},
  ): void {
    const state = connection.state
    console.log(
      JSON.stringify({
        component: 'RelayBun',
        event,
        connectionId: connection.id,
        phase: state.kind,
        sessionId: state.kind === 'data' ? state.record.session.selection.sessionId : undefined,
        role: state.kind === 'data' ? state.role : undefined,
        elapsedMs: Math.round(performance.now() - connection.startedAt),
        ...fields,
      }),
    )
  }

  private close(
    connection: Connection,
    reason: CloseReason,
    detail: string = reason,
    remote?: { code: number } | { error: true },
  ): void {
    if (connection.state.kind === 'closing') return
    if (remote && 'code' in remote) this.log(connection, 'socket_closed', { code: remote.code })
    else this.log(connection, remote ? 'socket_error' : 'socket_closing', { reason, detail })
    const previous = connection.state
    connection.state = { kind: 'closing' }
    connection.deadline = performance.now() + this.config.closeGraceMs
    if (previous.kind === 'data') previous.record.session.close(reason)
    else if (previous.kind === 'proxy') previous.link.close()
    else if (previous.kind === 'listener') {
      const target = previous.target
      if (target.listener === connection) target.listener = undefined
      // Already-ready streams survive loss of the rendezvous listener; only incomplete offers end.
      for (const record of target.sessions)
        if (record.session.state === 'waiting') record.session.close('RELAY_UNAVAILABLE')
      this.dropTarget(target)
    }
    connection.sender?.discardQueue()
    if (!connection.socket) {
      this.forget(connection)
      return
    }
    connection.socket.close(reason === 'NORMAL' ? 1000 : reason === 'PROTOCOL_ERROR' ? 1002 : 1008, detail)
  }

  private forget(connection: Connection): void {
    if (!this.connections.delete(connection)) return
    connection.sender?.dispose()
    connection.socket = undefined
    connection.sender = undefined
    this.checkDrained()
  }

  private tick(): void {
    const now = performance.now()
    for (const connection of this.connections) {
      if (connection.state.kind === 'closing') {
        if (now >= connection.deadline) {
          connection.socket?.terminate()
          this.forget(connection)
        }
      } else if (
        (connection.state.kind === 'new' || connection.state.kind === 'routing') &&
        now >= connection.deadline
      )
        this.close(connection, 'CANCELLED')
      else if (
        (connection.state.kind === 'listener' &&
          connection.state.probe &&
          now >= connection.state.probe.deadline) ||
        (connection.state.kind === 'proxy' && !connection.state.link.healthy(now, this.config.stallMs)) ||
        (connection.sender && !connection.sender.healthy(now, this.config.stallMs))
      )
        this.close(connection, 'STALLED')
    }
    for (const { session } of this.sessions.values()) session.tick(now)
  }

  getStats() {
    let pendingSessions = 0
    let queuedBytes = 0
    let nativeBytes = 0
    for (const { session } of this.sessions.values()) if (session.state === 'waiting') pendingSessions++
    for (const connection of this.connections) {
      const stats = connection.sender?.stats
      queuedBytes += stats?.queuedBytes ?? 0
      nativeBytes += stats?.nativeBytes ?? 0
    }
    return {
      draining: this.leaving,
      connections: this.connections.size,
      targets: this.targets.size,
      pendingSessions,
      activeSessions: this.sessions.size - pendingSessions,
      bufferBytes: this.bufferBudget.used,
      queuedBytes,
      nativeBytes,
      acceptedConnections: this.acceptedConnections,
      rejectedConnections: this.rejectedConnections,
      routedConnections: this.routedConnections,
      sessionsCreated: this.sessionsCreated,
      sessionsClosed: this.sessionsClosed,
      protocolErrors: this.protocolErrors,
      rateRejections: this.rateRejections,
      grantRejections: this.grantRejections,
      receivedBytes: this.receivedBytes.toString(),
      sentBinaryBytes: this.sentBinaryBytes.toString(),
    }
  }

  beginDrain(): void {
    if (this.draining) return
    this.leaving = true
    this.draining = true
    for (const connection of this.connections) {
      if (connection.state.kind === 'proxy') continue // The owner decides when that session ends.
      if (connection.state.kind !== 'data' || connection.state.record.session.state !== 'ready')
        this.close(connection, 'RELAY_UNAVAILABLE')
    }
  }

  /** Closes desktop listeners at half the upgrade rate, so that reconnecting to the remaining
   * replicas does not trip their limits. Until its turn, each target stays reachable. */
  private async releaseListeners(): Promise<void> {
    this.releasing = true
    const intervalMs = 100
    const batch = Math.max(1, Math.floor((this.config.connectionsPerSecond * intervalMs) / 2000))
    while (true) {
      const listeners = [...this.connections].filter(({ state }) => state.kind === 'listener')
      for (const listener of listeners.slice(0, batch)) this.close(listener, 'RELAY_UNAVAILABLE')
      if (listeners.length <= batch) return
      await Bun.sleep(intervalMs)
    }
  }

  stop(graceMs = this.config.drainMs): Promise<void> {
    if (this.stopping) return this.stopping
    if (!Number.isSafeInteger(graceMs) || graceMs < 0) throw new Error('Invalid drain deadline')
    this.leaving = true
    this.stopping = (async () => {
      if (graceMs > 0 && this.config.drainDelayMs > 0) {
        await Bun.sleep(this.config.drainDelayMs)
        await this.releaseListeners()
      }
      this.beginDrain()
      if (graceMs > 0 && this.busy()) {
        let timer: ReturnType<typeof setTimeout> | undefined
        await new Promise<void>((resolve) => {
          this.onDrained = resolve
          timer = setTimeout(resolve, graceMs)
        })
        clearTimeout(timer)
        this.onDrained = undefined
      }
      clearInterval(this.ticker)
      for (const connection of this.connections) {
        this.close(connection, 'RELAY_UNAVAILABLE')
        connection.socket?.terminate()
        this.forget(connection)
      }
      this.directory?.stop()
      await Promise.all([this.server.stop(true), this.peerServer?.stop(true)])
    })()
    return this.stopping
  }
}
