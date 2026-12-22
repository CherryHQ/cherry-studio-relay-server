import { lookup } from 'node:dns/promises'
import { networkInterfaces } from 'node:os'

import { accessGrantProtocols, relaySubprotocol, rendezvousPath } from '@cherrystudio/relay-protocol'

import type { BufferBudget } from '../core/forwarding.js'

export const peerLocatePath = '/internal/v1/locate'
const refreshMs = 5000
const maxPeers = 16

/** Replicas of one deployment. Each keeps its own listeners and sessions; there is no shared store. */
export interface ClusterOptions {
  readonly hostname?: string
  /** Internal port, never published by the public Service or load balancer. */
  readonly port: number
  /** Current `host:port` addresses. Including this replica is harmless. */
  readonly discover: () => Promise<readonly string[]>
}

export type PeerQuery =
  | { readonly kind: 'target'; readonly targetId: string }
  | { readonly kind: 'session'; readonly sessionId: string; readonly ownerEpoch: string }
  /** Asked before registering a listener so that one target never has two owners. */
  | { readonly kind: 'claim'; readonly targetId: string; readonly claimant: string }

export function parsePeerQuery(value: unknown): PeerQuery {
  if (typeof value !== 'object' || value === null) throw new Error('Invalid peer query')
  const query = value as Record<string, unknown>
  const text = (name: string): string => {
    const field = query[name]
    if (typeof field !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(field))
      throw new Error('Invalid peer query')
    return field
  }
  if (query.kind === 'target') return { kind: 'target', targetId: text('targetId') }
  if (query.kind === 'claim') return { kind: 'claim', targetId: text('targetId'), claimant: text('claimant') }
  if (query.kind === 'session')
    return { kind: 'session', sessionId: text('sessionId'), ownerEpoch: text('ownerEpoch') }
  throw new Error('Invalid peer query')
}

/** A headless Service name resolves to every replica, including ones that are starting or draining. */
export function dnsPeers(host: string, port: number): () => Promise<string[]> {
  return async () => {
    const own = new Set(
      Object.values(networkInterfaces()).flatMap((entries) => entries?.map((entry) => entry.address) ?? []),
    )
    const records = await lookup(host, { all: true })
    return records
      .filter(({ address }) => !own.has(address))
      .map(({ address, family }) => `${family === 6 ? `[${address}]` : address}:${port}`)
  }
}

export class PeerDirectory {
  private peers: readonly string[] = []
  private refreshing = false
  private readonly timer: ReturnType<typeof setInterval>
  /** False until discovery first succeeds; a replica that cannot see its peers must not take traffic. */
  ready = false

  constructor(
    private readonly discover: () => Promise<readonly string[]>,
    private readonly timeoutMs: number,
    private readonly report: (event: string, fields: Record<string, string | number>) => void,
  ) {
    this.timer = setInterval(() => void this.refresh(), refreshMs)
    this.timer.unref()
    void this.refresh()
  }

  /** Keeps the last known peers when discovery fails. */
  async refresh(): Promise<void> {
    if (this.refreshing) return
    this.refreshing = true
    try {
      const peers = [...new Set(await this.discover())].slice(0, maxPeers)
      if (!this.ready || peers.join() !== this.peers.join())
        this.report('peers_changed', { peers: peers.length })
      this.peers = peers
      this.ready = true
    } catch {
      this.report('peer_discovery_failed', { peers: this.peers.length })
    } finally {
      this.refreshing = false
    }
  }

  /** The first peer that answers yes. An unreachable peer counts as no after the timeout. */
  find(query: PeerQuery, grant: string | undefined): Promise<string | undefined> {
    const peers = this.peers
    if (!peers.length) return Promise.resolve(undefined)
    const cancel = new AbortController()
    const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(this.timeoutMs)])
    return new Promise((resolve) => {
      let remaining = peers.length
      for (const peer of peers)
        void this.ask(peer, query, grant, signal)
          .catch(() => {
            if (!cancel.signal.aborted) this.report('peer_unreachable', { peer, query: query.kind })
            return false
          })
          .then((found) => {
            if (found) {
              resolve(peer)
              cancel.abort()
            } else if (--remaining === 0) resolve(undefined)
          })
    })
  }

  private async ask(
    peer: string,
    query: PeerQuery,
    grant: string | undefined,
    signal: AbortSignal,
  ): Promise<boolean> {
    const response = await fetch(`http://${peer}${peerLocatePath}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(grant === undefined ? {} : { authorization: `Bearer ${grant}` }),
      },
      body: JSON.stringify(query),
      redirect: 'error',
      signal,
    })
    if (!response.ok) throw new Error('Peer rejected the query')
    const answer = (await response.json()) as { found?: unknown }
    return answer.found === true
  }

  stop(): void {
    clearInterval(this.timer)
  }
}

export interface PeerLinkHandlers {
  readonly message: (data: string | Uint8Array) => void
  readonly close: (code: number, reason: string) => void
}

/** One client socket carried to the replica that owns its session. Messages pass through unchanged;
 * the owner stays the only place that checks sequence, credit and tickets. */
export class PeerLink {
  private readonly socket: WebSocket
  private opened = false
  private closed = false
  private buffered = 0
  private progressAt: number
  private seenAt: number
  private pingedAt: number

  constructor(
    address: string,
    grant: string | undefined,
    first: string,
    private readonly handlers: PeerLinkHandlers,
    private readonly budget: BufferBudget,
    private readonly maxBufferBytes: number,
    now: number,
  ) {
    this.progressAt = this.seenAt = this.pingedAt = now
    this.socket = new WebSocket(`ws://${address}${rendezvousPath}`, {
      perMessageDeflate: false,
      // The owner verifies the grant again, so the internal port is no weaker than the public one.
      protocols: grant === undefined ? [relaySubprotocol] : accessGrantProtocols(grant),
    })
    this.socket.binaryType = 'arraybuffer'
    this.socket.addEventListener('open', () => {
      if (this.closed) return
      this.opened = true
      this.seen()
      if (!this.send(first)) this.finish(1008, 'RESOURCE_EXHAUSTED')
    })
    this.socket.addEventListener('message', (event) => {
      if (this.closed) return
      this.seen()
      handlers.message(
        typeof event.data === 'string' ? event.data : new Uint8Array(event.data as ArrayBuffer),
      )
    })
    this.socket.addEventListener('pong', () => this.seen())
    this.socket.addEventListener('error', () => this.finish(1006, ''))
    this.socket.addEventListener('close', (event) => this.finish(event.code, event.reason))
  }

  private seen(): void {
    this.seenAt = performance.now()
  }

  private observe(): void {
    const bytes = this.closed ? 0 : this.socket.bufferedAmount
    if (bytes === 0 || bytes < this.buffered) this.progressAt = performance.now()
    this.budget.adjust(bytes - this.buffered)
    this.buffered = bytes
  }

  /** False when not yet open or when the bounded output buffer is full. */
  send(data: string | Uint8Array): boolean {
    if (!this.opened || this.closed) return false
    this.observe()
    const size = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength
    if (this.buffered + size > this.maxBufferBytes || this.budget.used + size > this.budget.limit)
      return false
    this.socket.send(data)
    this.observe()
    return true
  }

  /** A crashed replica never sends a close frame, so silence has to be detected here. */
  healthy(now: number, stallMs: number): boolean {
    if (this.closed) return false
    this.observe()
    if (!this.opened) return now - this.seenAt < stallMs
    if (now - this.pingedAt >= stallMs) {
      this.pingedAt = now
      this.socket.ping()
    }
    return now - this.seenAt < stallMs * 3 && (this.buffered === 0 || now - this.progressAt < stallMs)
  }

  private finish(code: number, reason: string): void {
    if (this.closed) return
    this.close()
    this.handlers.close(code, reason)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.observe()
    this.socket.close(1000)
    // A frozen peer never completes the close handshake; do not keep its socket and buffers.
    setTimeout(() => this.socket.terminate(), 1000).unref()
  }
}
