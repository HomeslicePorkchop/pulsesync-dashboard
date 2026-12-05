import { create, fromJsonString, toJsonString, type MessageInitShape } from '@bufbuild/protobuf'
import type { Alert } from '@pulsesync/schemas/pulsesync/v1/alert_pb'
import {
  LiveEventSchema,
  LiveRequestSchema,
  type LiveEvent,
} from '@pulsesync/schemas/pulsesync/v1/live_pb'

/** A telemetry, alert or device-status event (not the feed's own acknowledgements). */
export type LiveData = Exclude<LiveEvent['event'], { case: 'subscribed' | undefined }>

export type LiveStatus =
  /** Connecting or authenticating for the first time. */
  | 'connecting'
  /** Authenticated and subscribed; events are arriving. */
  | 'live'
  /** The connection dropped; trying again with backoff. */
  | 'reconnecting'
  /**
   * Over the API's limits on requests or on the user's live connections
   * (close code 4429); trying again in a minute or so, until live again or
   * another failure.
   */
  | 'limited'
  /** The user isn't on the staff list (close code 4403); not retried. */
  | 'forbidden'
  /** The server rejected a request (4400) or a message as too big (1009); not retried. */
  | 'rejected'
  /** Stopped, or signed out. */
  | 'stopped'

export interface Subscription {
  wards: string[]
  patientIds: string[]
}

/** The socket API the feed uses, so tests can pass a fake. */
export interface LiveSocket {
  readonly readyState: number
  onopen: ((event: Event) => void) | null
  onmessage: ((event: MessageEvent) => void) | null
  onclose: ((event: CloseEvent) => void) | null
  send(data: string): void
  close(code?: number, reason?: string): void
}

export interface LiveFeedOptions {
  /** The live feed's URL, e.g. ws://localhost:8000/v1/live. */
  url: string
  /** The signed-in user's ID token, refreshed first if `forceRefresh`; null when signed out. */
  getToken(forceRefresh?: boolean): Promise<string | null>
  onData(data: LiveData): void
  onStatus(status: LiveStatus): void
  /**
   * The patients the server says the subscription covers, and the latest
   * alert of each of their open conditions, which replace any held. Every
   * event after it is newer. `subscription` is the one it answers, as passed
   * to subscribe(): a newer one may already be on its way.
   */
  onSubscribed?(patientIds: string[], openAlerts: Alert[], subscription: Subscription): void
  /**
   * Before the 'rejected' status: the oldest subscription still awaiting a
   * reply when the server rejected a request, or, with none awaiting, the
   * one it holds (before any subscribe, the current one, so no retry
   * follows); never a newer one not yet sent. The server answers in order,
   * so that's usually the request it rejected; but its close can overtake a
   * reply it had queued, making it an older one: at worst one retry too many.
   */
  onRejected?(subscription: Subscription): void
  createSocket?(url: string): LiveSocket
  random?(): number
  /** Overrides minSubscribeIntervalMs, for tests. */
  subscribeIntervalMs?: number
}

const open = 1
/** Reconnect delays double from this, up to maxDelayMs, with jitter. */
const baseDelayMs = 1_000
const maxDelayMs = 30_000
/** A connection counts as healthy, resetting the backoff, after this long. */
const healthyAfterMs = 30_000
/** Send a fresh token this long before the current one expires (it lasts an hour). */
const refreshBeforeExpiryMs = 5 * 60_000
/** Never refresh more often than this, whatever the token says. */
const minRefreshMs = 60_000
/** After a scheduled refresh fails, try again this soon, keeping the connection meanwhile. */
const refreshRetryMs = 30_000
/**
 * After a healthy connection drops (e.g. the API restarting), the first retry
 * is spread randomly over this long, so a site's PCs don't all reconnect in
 * the same second against Kong's per-IP upgrade limit.
 */
const firstRetrySpreadMs = 5_000
/** When a token's lifetime can't be read, refresh this often. */
const fallbackRefreshMs = 50 * 60_000
/**
 * Send a subscribe at most this often on a connection, the latest after a
 * wait, so moving quickly between pages stays within the API's limit of one
 * auth or subscribe a second (in bursts of up to 5). Per connection only: the
 * user's limit across connections (5 a second) isn't coordinated between tabs.
 */
const minSubscribeIntervalMs = 1_000
/**
 * After 4429 (over the API's request limits, or too many of the user's
 * connections), wait at least this long, plus up to half again at random,
 * before reconnecting, as the API asks.
 */
const rateLimitedDelayMs = 60_000

// Close codes from the API (api/openapi.yaml, "Live feed").
const closeBadRequest = 4400
const closeUnauthenticated = 4401
const closeForbidden = 4403
const closeRateLimited = 4429
const closeTooBig = 1009

// The API's limits on a subscription (internal/api/live.go in pulsesync-backend).
const maxMessageBytes = 8 << 10
const maxSubscribedWards = 20
const maxSubscribedPatients = 500
const maxIdLength = 128

/**
 * A connection to the API's live feed (GET /v1/live): authenticates with the
 * user's ID token, keeps it fresh, subscribes, and reconnects with backoff
 * when the connection drops. Messages are protojson LiveRequest/LiveEvent
 * (schemas/pulsesync/v1/live.proto in pulsesync-backend).
 *
 * After stop() no callback runs again, so a signed-out page never handles
 * another event.
 */
export class LiveFeed {
  private readonly options: LiveFeedOptions
  private socket: LiveSocket | null = null
  private subscription: Subscription = { wards: [], patientIds: [] }
  /** The subscription the server holds, as last sent on this socket. */
  private sent: Subscription | null = null
  /** What each request awaiting a reply on this socket was answered for, oldest first. */
  private awaiting: Subscription[] = []
  /** The parts so far of a reply the API split (`more`), until its last. */
  private parts: { patientIds: string[]; openAlerts: Alert[] } | null = null
  /**
   * When the current socket last sent a subscribe, for minSubscribeIntervalMs,
   * by performance.now(): the wall clock can step back (NTP, a corrected
   * workstation clock), which would hold page changes back as long.
   */
  private subscribedAt = -Infinity
  private stopped = true
  /** Whether the current socket's first auth was acknowledged. */
  private authenticated = false
  /**
   * When the current socket was acknowledged, for the backoff reset, by
   * performance.now(): a wall-clock step would misjudge how long it was up.
   */
  private liveAt = 0
  private attempt = 0
  /** Whether the next reconnect follows a healthy connection (see firstRetrySpreadMs). */
  private afterHealthy = false
  private forceRefresh = false
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private refreshTimer: ReturnType<typeof setTimeout> | undefined
  private subscribeTimer: ReturnType<typeof setTimeout> | undefined

  constructor(options: LiveFeedOptions) {
    this.options = options
  }

  start() {
    if (!this.stopped) return
    this.stopped = false
    this.connect('connecting')
  }

  stop() {
    if (this.stopped) return
    this.stopped = true
    clearTimeout(this.reconnectTimer)
    clearTimeout(this.refreshTimer)
    clearTimeout(this.subscribeTimer)
    this.subscribeTimer = undefined
    const socket = this.socket
    this.socket = null
    if (socket) {
      socket.onopen = socket.onmessage = socket.onclose = null
      socket.close(1000, 'stopped')
    }
    this.options.onStatus('stopped')
  }

  /**
   * Replaces what the feed receives events for; sent now if authenticated
   * (or, within a second of the last, the latest a second after it), and on
   * every reconnect.
   */
  subscribe(subscription: Subscription) {
    this.subscription = subscription
    if (this.socket && this.authenticated) this.sendSubscribe(this.socket)
  }

  private connect(status: LiveStatus) {
    if (this.stopped) return
    this.options.onStatus(status)
    const socket = (this.options.createSocket ?? ((url) => new WebSocket(url)))(this.options.url)
    this.socket = socket
    this.authenticated = false
    this.sent = null
    this.awaiting = []
    this.parts = null
    this.subscribedAt = -Infinity
    clearTimeout(this.subscribeTimer)
    this.subscribeTimer = undefined

    socket.onopen = () => void this.authenticate(socket)
    socket.onmessage = (message) => {
      if (this.socket !== socket || typeof message.data !== 'string') return
      let event: LiveEvent
      try {
        // Ignore fields and events this client doesn't know, so a newer server can't break it.
        event = fromJsonString(LiveEventSchema, message.data, { ignoreUnknownFields: true })
      } catch (error) {
        // Not the error itself: its message can quote the offending value, e.g. a vital.
        console.error('live feed: unreadable message', error instanceof Error ? error.name : '')
        return
      }
      const e = event.event
      if (e.case === 'subscribed') {
        // A reply over 16 KiB comes in parts, every one but the last with
        // `more`; the reply is all of them together. Other events may come
        // between parts (telemetry and device status, never alerts).
        const parts = this.parts ?? { patientIds: [], openAlerts: [] }
        parts.patientIds.push(...e.value.patientIds)
        parts.openAlerts.push(...e.value.openAlerts)
        this.parts = e.value.more ? parts : null
        if (e.value.more) return
        if (!this.authenticated) {
          // The reply to the first auth: now say what to receive.
          this.authenticated = true
          this.liveAt = performance.now()
          this.forceRefresh = false
          this.sendSubscribe(socket)
          this.options.onStatus('live')
        } else {
          // A reply to a subscribe or a re-auth, in the order they were sent.
          const answered = this.awaiting.shift() ?? this.sent ?? this.subscription
          this.options.onSubscribed?.(parts.patientIds, parts.openAlerts, answered)
        }
      } else if (e.case !== undefined) {
        this.options.onData(e)
      }
    }
    socket.onclose = (event) => {
      if (this.socket !== socket) return
      this.socket = null
      clearTimeout(this.refreshTimer)
      clearTimeout(this.subscribeTimer)
      this.subscribeTimer = undefined
      if (
        event.code === closeForbidden ||
        event.code === closeBadRequest ||
        event.code === closeTooBig
      ) {
        // Retrying would get the same answer, and a fast loop would spend the
        // whole site's share of Kong's per-IP upgrade limit.
        this.stopped = true
        if (event.code !== closeForbidden) {
          console.error('live feed: server rejected a request', event.code, event.reason)
          this.options.onRejected?.(this.awaiting[0] ?? this.sent ?? this.subscription)
        }
        this.options.onStatus(event.code === closeForbidden ? 'forbidden' : 'rejected')
        return
      }
      if (event.code === closeUnauthenticated) this.forceRefresh = true
      // Only a connection that stayed up resets the backoff, so a failure
      // right after auth can't reconnect every second.
      if (this.authenticated && performance.now() - this.liveAt >= healthyAfterMs) {
        this.attempt = 0
        this.afterHealthy = true
      }
      // 4409 (superseded: this connection had stopped answering pings) is
      // retried as usual.
      this.scheduleReconnect(event.code === closeRateLimited)
    }
  }

  private async authenticate(socket: LiveSocket) {
    let token: string | null
    try {
      token = await this.options.getToken(this.forceRefresh)
    } catch (error) {
      console.error('live feed: no ID token', error instanceof Error ? error.name : '')
      if (this.socket !== socket) return
      if (this.authenticated) {
        // A scheduled refresh failed (e.g. Google's token endpoint is
        // unreachable) but the current token still works: keep the
        // connection and try again. If the token runs out first, the server
        // closes with 4401 and the reconnect forces a refresh.
        clearTimeout(this.refreshTimer)
        this.refreshTimer = setTimeout(() => void this.authenticate(socket), refreshRetryMs)
        return
      }
      socket.close(1000, 'no token')
      return
    }
    if (this.socket !== socket || socket.readyState !== open) return
    if (token === null) {
      // Signed out.
      this.stop()
      return
    }
    this.send(socket, { case: 'auth', value: { token } })
    // A re-auth is answered for the subscription the server holds.
    if (this.authenticated && this.sent) this.awaiting.push(this.sent)
    if (this.authenticated) this.forceRefresh = false // a scheduled refresh went through
    // Re-authenticate before the token expires, or the server closes the
    // connection. The token may be up to 55 minutes old (Firebase hands out
    // its cached one until 5 minutes before expiry), so the earlier of its
    // remaining time by this clock and its whole lifetime from now counts: a
    // wrong clock can only make a refresh earlier, and never more often than
    // once a minute.
    clearTimeout(this.refreshTimer)
    const times = tokenTimes(token)
    const delay =
      times === null
        ? fallbackRefreshMs
        : Math.max(
            minRefreshMs,
            Math.min(times.lifetimeMs, times.expiresAtMs - Date.now()) - refreshBeforeExpiryMs,
          )
    this.refreshTimer = setTimeout(() => {
      this.forceRefresh = true
      void this.authenticate(socket)
    }, delay)
  }

  private sendSubscribe(socket: LiveSocket) {
    if (this.subscribeTimer !== undefined) return // the latest goes when it fires
    const interval = this.options.subscribeIntervalMs ?? minSubscribeIntervalMs
    const wait = this.subscribedAt + interval - performance.now()
    if (wait > 0) {
      // Whatever is the subscription then goes: changes meanwhile coalesce.
      this.subscribeTimer = setTimeout(() => {
        this.subscribeTimer = undefined
        if (this.socket === socket) this.sendSubscribeNow(socket)
      }, wait)
      return
    }
    this.sendSubscribeNow(socket)
  }

  private sendSubscribeNow(socket: LiveSocket) {
    this.subscribedAt = performance.now()
    this.send(socket, { case: 'subscribe', value: this.subscription })
    this.sent = this.subscription
    this.awaiting.push(this.subscription)
  }

  /** Bytes the subscribe message would take, for fitSubscription. */
  static subscribeBytes(subscription: Subscription): number {
    const request = create(LiveRequestSchema, {
      request: { case: 'subscribe', value: subscription },
    })
    return new TextEncoder().encode(toJsonString(LiveRequestSchema, request)).length
  }

  private send(socket: LiveSocket, request: MessageInitShape<typeof LiveRequestSchema>['request']) {
    socket.send(toJsonString(LiveRequestSchema, create(LiveRequestSchema, { request })))
  }

  private scheduleReconnect(rateLimited = false) {
    if (this.stopped) return
    // Exponential backoff with jitter (half fixed, half random), so a ward of
    // PCs behind one address doesn't reconnect in step and hit Kong's
    // per-IP limit on upgrades.
    const random = (this.options.random ?? Math.random)()
    const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** this.attempt)
    const delay = rateLimited
      ? rateLimitedDelayMs + random * (rateLimitedDelayMs / 2)
      : this.afterHealthy
        ? random * firstRetrySpreadMs
        : ceiling / 2 + random * (ceiling / 2)
    this.afterHealthy = false
    this.attempt++
    // 'limited' stays through the reconnect, so the reason doesn't flicker
    // away and back while the account stays over its limits.
    const status = rateLimited ? 'limited' : 'reconnecting'
    this.options.onStatus(status)
    this.reconnectTimer = setTimeout(() => this.connect(status), delay)
  }
}

/**
 * A JWT's lifetime (exp - iat) and expiry, in ms, read without checking it
 * (the server does that); null if unreadable. Firebase ID tokens last an hour.
 */
export function tokenTimes(token: string): { lifetimeMs: number; expiresAtMs: number } | null {
  try {
    const payload = token.split('.')[1]
    const json = atob(payload.replace(/-/g, '+').replace(/_/g, '/'))
    const { exp, iat } = JSON.parse(json) as { exp?: unknown; iat?: unknown }
    if (typeof exp !== 'number' || typeof iat !== 'number' || exp <= iat) return null
    return { lifetimeMs: (exp - iat) * 1000, expiresAtMs: exp * 1000 }
  } catch {
    return null
  }
}

/**
 * A subscription the API accepts: without IDs or ward names it rejects
 * (empty, or over 128 bytes of UTF-8, as Go's len counts), within its count limits, and small enough
 * to fit in one message (8 KiB), keeping wards first. `dropped` counts what
 * was left out.
 */
export function fitSubscription(
  wards: string[],
  patientIds: string[],
): { subscription: Subscription; dropped: number } {
  const encoder = new TextEncoder()
  const valid = (id: string) => id !== '' && encoder.encode(id).length <= maxIdLength
  const subscription: Subscription = {
    wards: wards.filter(valid).slice(0, maxSubscribedWards),
    patientIds: patientIds.filter(valid).slice(0, maxSubscribedPatients),
  }
  while (LiveFeed.subscribeBytes(subscription) > maxMessageBytes) {
    if (subscription.patientIds.length > 0) subscription.patientIds.pop()
    else subscription.wards.pop()
  }
  const dropped =
    wards.length + patientIds.length - subscription.wards.length - subscription.patientIds.length
  return { subscription, dropped }
}

/** The live feed's URL for an API base URL: same host, ws:// or wss://. */
export function liveUrl(apiBaseUrl: string): string {
  const url = new URL(`${apiBaseUrl}/v1/live`)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.toString()
}
