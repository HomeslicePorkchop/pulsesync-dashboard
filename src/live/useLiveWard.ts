import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { useApiClient } from '../api/ApiContext'
import { unwrap } from '../api/client'
import type { LiveStatus, Subscription } from './LiveFeed'
import { useCreateFeed } from './LiveContext'
import { RulesLoader } from './rulesLoader'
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
 * re-rendering about once a second. The feed connects on mount and closes on
 * unmount, which includes every sign-out: RequireAuth unmounts the page.
 * `key` must change whenever `subscription` does.
 *
 * Alerts only clear while the feed is up, and their clear clocks restart when
 * it reconnects (see WardState.resume). When an alert arrives for a patient
 * whose rules aren't loaded or don't match it, their thresholds are fetched
 * (see RulesLoader), so an alert's rule is judged on both its bounds.
 */
export function useLiveWard(key: string, subscription: Subscription): LiveWard {
  const createFeed = useCreateFeed()
  const client = useApiClient()
  const [state] = useState(() => new WardState())
  const [status, setStatus] = useState<LiveStatus>('connecting')
  const [liveSince, setLiveSince] = useState<number | null>(null)
  const [wasLive, setWasLive] = useState(false)
  const [covered, setCovered] = useState<Set<string> | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const currentSubscription = useEffectEvent(() => subscription)
  const live = useRef(false)

  useEffect(() => {
    const rules = new RulesLoader(
      (id) =>
        unwrap(client.GET('/v1/patients/{id}/thresholds', { params: { path: { id } } })).then(
          (r) => r.thresholds,
        ),
      (id, thresholds, requestedAt) => state.setRules(id, thresholds, requestedAt),
    )
    const feed = createFeed({
      onData: (data) => {
        state.apply(data, Date.now())
        // Without the rule's bounds, an alert is judged on the side it crossed.
        if (data.case === 'alert' && state.needsRules(data.value.patientId)) {
          rules.request(data.value.patientId)
        }
      },
      onStatus: (next) => {
        const t = Date.now()
        live.current = next === 'live'
        if (next === 'live') {
          state.resume(t)
          setWasLive(true)
        }
        setStatus(next)
        setLiveSince(next === 'live' ? t : null)
        if (next !== 'live') setCovered(null)
      },
      onSubscribed: (patientIds) => setCovered(new Set(patientIds)),
    })
    feed.subscribe(currentSubscription())
    feed.start()
    const tick = setInterval(() => {
      const t = Date.now()
      // While the feed is down nothing can show a vital back in range.
      if (live.current) state.expire(t)
      setNow(t)
    }, renderEveryMs)
    return () => {
      clearInterval(tick)
      feed.stop()
      rules.stop()
    }
  }, [createFeed, client, state, key])

  return { state, status, liveSince, wasLive, covered, now }
}
