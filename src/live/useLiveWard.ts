import { useEffect, useState } from 'react'
import type { LiveStatus, Subscription } from './LiveFeed'
import { useLiveFeed } from './LiveSession'
import { WardState } from './wardState'

/** How often the tiles re-render: batches a busy ward's frames, and moves time-based states on. */
const renderEveryMs = 1_000

export interface LiveWard {
  state: WardState
  status: LiveStatus
  /** When the feed last (re)connected, or null while it's down. */
  liveSince: number | null
  /** Whether the feed has been live at least once, so a gap makes tiles out of date. */
  wasLive: boolean
  /** The patients the server says the subscription covers, once it has said. */
  covered: Set<string> | null
  now: number
}

/**
 * Streams live events for the given wards and patients into a WardState,
 * re-rendering about once a second, from the session's live feed (see
 * LiveSession). `key` must change whenever `subscription` does.
 *
 * Each subscribe reply's open alerts replace the alerts held for the
 * patients it covers, so a reconnect corrects any alert or clear missed
 * while the feed was down.
 */
export function useLiveWard(key: string, subscription: Subscription): LiveWard {
  const [state] = useState(() => new WardState())
  const [status, setStatus] = useState<LiveStatus>('connecting')
  const [liveSince, setLiveSince] = useState<number | null>(null)
  const [wasLive, setWasLive] = useState(false)
  const [covered, setCovered] = useState<Set<string> | null>(null)
  const [now, setNow] = useState(() => Date.now())

  useLiveFeed(key, subscription, {
    onData: (data) => state.apply(data, Date.now()),
    onStatus: (next) => {
      if (next === 'live') setWasLive(true)
      setStatus(next)
      setLiveSince(next === 'live' ? Date.now() : null)
      if (next !== 'live') setCovered(null)
    },
    onSubscribed: (patientIds, openAlerts) => {
      state.replaceAlerts(patientIds, openAlerts, Date.now())
      setCovered(new Set(patientIds))
    },
  })

  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), renderEveryMs)
    return () => clearInterval(tick)
  }, [])

  return { state, status, liveSince, wasLive, covered, now }
}
