import type { Alert } from '@pulsesync/schemas/pulsesync/v1/alert_pb'
import { createContext, useContext, useEffect, useEffectEvent } from 'react'
import type { CreateFeed } from './LiveContext'
import {
  fitSubscription,
  type LiveData,
  type LiveFeed,
  type LiveStatus,
  type Subscription,
} from './LiveFeed'

/** What a page hears from the session's live feed. */
export interface LiveListener {
  /**
   * Every event from the first reply to this page's subscription on: events
   * say which patient they're for, but not which ward, so pages keep their
   * own. (Events before that reply were for the previous page.)
   */
  onData(data: LiveData): void
  /** The feed's status; the current one straight away, when the page registers. */
  onStatus(status: LiveStatus): void
  /**
   * The reply to a subscription that included this page's: the patients it
   * covers and their open alerts. A page that registers waits for its own.
   */
  onSubscribed?(patientIds: string[], openAlerts: Alert[]): void
}

interface Registration {
  subscription: Subscription
  listener: LiveListener
  /**
   * Whether a reply to a subscription including this one has come. The API
   * answers a subscribe before any event for it, so events from then on are
   * for this page too.
   */
  answered: boolean
}

/**
 * One live-feed connection for the whole session, shared by the pages that
 * show live data, so moving between them opens no new connection (Kong
 * allows 30 upgrades a minute per IP, which a ward's PCs share). It
 * subscribes to all the pages' subscriptions at once, within the API's
 * limits. It connects when a page first needs it, then stays connected,
 * subscribed to nothing while no page needs it, until stop().
 */
export class LiveSession {
  private readonly feed: LiveFeed
  private readonly registrations = new Set<Registration>()
  /** Which pages each subscription sent was for, to send its reply to. */
  private readonly sentFor = new WeakMap<Subscription, Set<Registration>>()
  private status: LiveStatus = 'connecting'
  private updateQueued = false
  private state: 'idle' | 'started' | 'connected' | 'stopped' = 'idle'
  /**
   * The subscription given to the feed last, and, once the API has rejected
   * a request, the one it rejected, as the feed says (see onRejected: not a
   * newer one still waiting to be sent; at worst an older one, for one retry
   * too many).
   */
  private sent = ''
  private rejected: string | null = null

  constructor(createFeed: CreateFeed) {
    this.feed = createFeed({
      onData: (data) => {
        for (const r of [...this.registrations]) if (r.answered) r.listener.onData(data)
      },
      onStatus: (status) => {
        this.status = status
        for (const r of [...this.registrations]) r.listener.onStatus(status)
        // The pages open now may already want another subscription, given
        // to the feed while the rejected one awaited its reply.
        if (status === 'rejected') this.retryIfChanged()
      },
      onRejected: (subscription) => {
        this.rejected = JSON.stringify(subscription)
      },
      onSubscribed: (patientIds, openAlerts, subscription) => {
        for (const r of this.sentFor.get(subscription) ?? []) {
          if (!this.registrations.has(r)) continue
          r.answered = true
          r.listener.onSubscribed?.(patientIds, openAlerts)
        }
      },
    })
  }

  /** Lets the feed connect, now if a page has registered, or when one does. */
  start() {
    if (this.state === 'connected') return
    this.state = 'started'
    if (this.registrations.size > 0) this.connect()
  }

  stop() {
    if (this.state === 'connected') this.feed.stop()
    this.state = 'stopped'
  }

  private connect() {
    this.state = 'connected'
    this.update()
    this.feed.start()
  }

  /** Adds a page's subscription to the feed's, until the returned function is called. */
  register(subscription: Subscription, listener: LiveListener): () => void {
    const registration = { subscription, listener, answered: false }
    this.registrations.add(registration)
    listener.onStatus(this.status)
    if (this.state === 'started') this.connect()
    else this.queueUpdate()
    return () => {
      this.registrations.delete(registration)
      this.queueUpdate()
    }
  }

  /** Subscribes once for all the registrations changed together, e.g. by moving to another page. */
  private queueUpdate() {
    if (this.updateQueued) return
    this.updateQueued = true
    queueMicrotask(() => {
      this.updateQueued = false
      this.update()
    })
  }

  private update() {
    const wards = new Set<string>()
    const patientIds = new Set<string>()
    for (const { subscription } of this.registrations) {
      subscription.wards.forEach((w) => wards.add(w))
      subscription.patientIds.forEach((id) => patientIds.add(id))
    }
    // Sent even if unchanged: a page that just registered needs a reply with its open alerts.
    const { subscription } = fitSubscription([...wards], [...patientIds])
    this.sentFor.set(subscription, new Set(this.registrations))
    this.sent = JSON.stringify(subscription)
    this.feed.subscribe(subscription)
    this.retryIfChanged()
  }

  private retryIfChanged() {
    // The API rejected a request (4400, 1009): another subscription, from the
    // pages open now, tries again, as a newly opened page did before the feed
    // was shared. Not the same one, which would be rejected again; not while
    // no page is open (between pages), which would connect for nothing, and
    // then send the next page's subscription unchecked; and not after 4403:
    // the user isn't on the staff list.
    if (
      this.state === 'connected' &&
      this.status === 'rejected' &&
      this.registrations.size > 0 &&
      this.sent !== this.rejected
    ) {
      this.feed.start()
    }
  }
}

export const LiveSessionContext = createContext<LiveSession | null>(null)

/**
 * Hears the session's live feed while mounted, for `subscription`. `key`
 * must change whenever `subscription` does.
 */
export function useLiveFeed(key: string, subscription: Subscription, listener: LiveListener) {
  const session = useContext(LiveSessionContext)
  if (!session) throw new Error('useLiveFeed must be used inside a LiveSessionProvider')
  const currentSubscription = useEffectEvent(() => subscription)
  const onData = useEffectEvent((data: LiveData) => listener.onData(data))
  const onStatus = useEffectEvent((status: LiveStatus) => listener.onStatus(status))
  const onSubscribed = useEffectEvent((patientIds: string[], openAlerts: Alert[]) =>
    listener.onSubscribed?.(patientIds, openAlerts),
  )

  useEffect(
    () =>
      session.register(currentSubscription(), {
        onData: (data) => onData(data),
        onStatus: (status) => onStatus(status),
        onSubscribed: (patientIds, openAlerts) => onSubscribed(patientIds, openAlerts),
      }),
    [session, key],
  )
}
