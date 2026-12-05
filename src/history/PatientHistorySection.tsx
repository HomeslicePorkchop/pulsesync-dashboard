import { useEffect, useMemo, useRef, useState } from 'react'
import { unwrap, type Schemas } from '../api/client'
import { useApi, type ApiResult } from '../api/useApi'
import { fitSubscription, type LiveStatus } from '../live/LiveFeed'
import { useLiveFeed } from '../live/LiveSession'
import type { VitalKey } from '../live/wardState'
import { RetryButton } from '../components/RetryButton'
import { ApiErrorMessage } from '../pages/ApiErrorMessage'
import { PatientHistory } from './patientHistory'
import { HistorySeries, vitalKeys, type Window } from './series'
import { formatValue } from '../thresholds/rules'
import { VitalChart } from './VitalChart'

type Threshold = Schemas['Threshold']
type HistoryReply = ConstructorParameters<typeof HistorySeries>[0]

const noRules: Threshold[] = []

const ranges = [
  { id: '15m', label: '15 min', long: 'Last 15 minutes', ms: 15 * 60_000 },
  { id: '1h', label: '1 h', long: 'Last hour', ms: 60 * 60_000 },
  { id: '24h', label: '24 h', long: 'Last 24 hours', ms: 24 * 60 * 60_000 },
  { id: '7d', label: '7 d', long: 'Last 7 days', ms: 7 * 24 * 60 * 60_000 },
] as const

type RangeId = (typeof ranges)[number]['id']

const vitals: Record<VitalKey, { title: string; unit: string; digits: number }> = {
  heart_rate: { title: 'Heart rate', unit: 'bpm', digits: 0 },
  spo2: { title: 'SpO₂', unit: '%', digits: 0 },
  temperature: { title: 'Temperature', unit: '°C', digits: 1 },
}

/** How often the charts move on and take in live frames. */
const renderEveryMs = 1_000

/**
 * A patient's vitals over the chosen range, from the API's aggregates, kept
 * up to date from the live feed, with the alert rules in force now and the
 * alerts received since the page opened.
 */
export default function PatientHistorySection({
  patientId,
  thresholds,
}: {
  patientId: string
  /** The patient's rules in force, loaded by the page (useRules), again after each change. */
  thresholds: ApiResult<Threshold[]>
}) {
  const [rangeId, setRangeId] = useState<RangeId>('1h')
  const range = ranges.find((r) => r.id === rangeId)!
  // Whether the last reload was the automatic one after an outage: "Try
  // again" takes focus only after the user's own retry fails.
  const [autoReloaded, setAutoReloaded] = useState(false)
  const [store] = useState(() => new PatientHistory(patientId))
  const now = useNow()
  const history = useApi(`history:${patientId}:${rangeId}`, async (client, signal) => {
    // A range loaded recently is still up to date (live frames keep it so).
    // By the render's clock, so this and the render agree on whether it's reused.
    const reusable = store.reusable(rangeId, now)
    if (reusable) return reusable
    // Up to the server's now (no `to`), so its reply's end is on the same
    // clock as frames' receipt times: see HistorySeries.addFrame.
    const reply = await unwrap(
      client.GET('/v1/patients/{id}/telemetry', {
        params: {
          path: { id: patientId },
          query: { from: new Date(Date.now() - range.ms).toISOString() },
        },
        signal,
      }),
    )
    new HistorySeries(reply) // throws here, for useApi to show, if it's unusable
    return reply
  })
  const status = usePatientLive(store, () => {
    setAutoReloaded(true)
    history.reload()
  })
  const retryHistory = {
    reload: () => {
      setAutoReloaded(false)
      history.reload()
    },
    reloaded: history.reloaded && !autoReloaded,
  }

  // The last history loaded, shown while it loads again after an outage, or
  // if that fails (so no "Try again" takes focus unasked), and while a newly
  // chosen range loads: the live frames keep it up to date meanwhile.
  const [lastLoaded, setLastLoaded] = useState<{ rangeId: RangeId; data: HistoryReply } | null>(
    null,
  )
  if (history.status === 'success' && lastLoaded?.data !== history.data) {
    setLastLoaded({ rangeId, data: history.data })
  }
  // A range reused is shown at once, not "updating" while useApi catches up.
  const reused = history.status === 'loading' ? store.reusable(rangeId, now) : null
  const shown =
    history.status === 'success'
      ? { rangeId, data: history.data }
      : reused
        ? { rangeId, data: reused }
        : lastLoaded && (lastLoaded.rangeId === rangeId || history.status === 'loading')
          ? lastLoaded
          : null
  // Another range's charts, until the chosen one's arrive.
  const updating = shown !== null && shown.rangeId !== rangeId
  const shownRange = shown ? ranges.find((r) => r.id === shown.rangeId)! : range
  const series = shown ? store.seriesFor(shown.rangeId, shown.data, now) : null
  const window: Window = [now - shownRange.ms, now]
  series?.dropBefore(window[0])
  // The last rules loaded, still drawn while they load again after a change,
  // so the bands and captions don't drop out meanwhile. None once they've
  // failed to load, so "Try again" doesn't bring back rules out of date.
  const [lastRules, setLastRules] = useState<Threshold[]>(noRules)
  const rules =
    thresholds.status === 'success'
      ? thresholds.data
      : thresholds.status === 'error'
        ? noRules
        : lastRules
  if (lastRules !== rules) setLastRules(rules)

  return (
    <section aria-labelledby="history-title">
      <h2 id="history-title">Vitals</h2>
      <div className="range-picker" role="group" aria-label="Time range">
        {ranges.map((r) => (
          <button
            key={r.id}
            type="button"
            className={r.id === rangeId ? '' : 'secondary'}
            aria-pressed={r.id === rangeId}
            onClick={() => setRangeId(r.id)}
          >
            {r.label}
          </button>
        ))}
      </div>
      <p className="hint">
        {liveNote(status)} Alert markers show only alerts since this page was opened.
      </p>
      {thresholds.status === 'error' && (
        <ApiErrorMessage error={thresholds.error} what="the alert thresholds" retry={thresholds} />
      )}
      {history.status === 'loading' && !series && <p className="status">Loading vitals…</p>}
      {updating && (
        <p className="status" role="status">
          Updating to {range.long.toLowerCase()}: showing {shownRange.long.toLowerCase()} until
          then.
        </p>
      )}
      {history.status === 'error' &&
        (series ? (
          <div>
            <p className="hint">Couldn't refresh the vitals: the charts may have a gap.</p>
            <div className="actions">
              <RetryButton error={history.error} onRetry={retryHistory.reload} />
            </div>
          </div>
        ) : (
          <ApiErrorMessage error={history.error} what="the vitals" retry={retryHistory} />
        ))}
      {series &&
        vitalKeys.map((key) => {
          const columns = series.columns(key, window)
          const alerts = store.alerts(key, window)
          const metricRules = rules.filter((t) => t.metric === key)
          return (
            <figure
              key={key}
              className="vital"
              aria-labelledby={`vital-${key}`}
              aria-busy={updating}
            >
              <h3 id={`vital-${key}`}>{vitals[key].title}</h3>
              <VitalChart
                columns={columns}
                range={window}
                thresholds={metricRules}
                alerts={alerts}
                unit={vitals[key].unit}
              />
              <figcaption>
                {describe(key, shownRange.long, series.summary(key, window))}{' '}
                {describeRules(key, metricRules)}{' '}
                {alerts.length === 0
                  ? 'No alerts in this range since this page was opened.'
                  : `${alerts.length} ${alerts.length === 1 ? 'alert' : 'alerts'} in this range since this page was opened.`}
              </figcaption>
            </figure>
          )
        })}
    </section>
  )
}

/**
 * Feeds the store's patient's live frames and alerts into it, from the session's
 * live feed, and returns its status. Calls `onReconnected` when the
 * feed is back after an outage, to load the history again over the frames it
 * missed.
 */
function usePatientLive(store: PatientHistory, onReconnected: () => void) {
  const { patientId } = store
  const [status, setStatus] = useState<LiveStatus>('connecting')
  const previous = useRef<LiveStatus>('connecting')
  const subscription = useMemo(() => fitSubscription([], [patientId]).subscription, [patientId])

  useLiveFeed(patientId, subscription, {
    onData: (data) => {
      if (data.case === 'telemetry') store.addFrame(data.value, Date.now())
      else if (data.case === 'alert') store.addAlert(data.value, Date.now())
    },
    onStatus: (next) => {
      if (next !== 'live') store.setLive(false)
      if (
        next === 'live' &&
        (previous.current === 'reconnecting' || previous.current === 'limited')
      ) {
        onReconnected()
      }
      previous.current = next
      setStatus(next)
    },
    // The patient's frames arrive from here on, not just once the feed is up.
    onSubscribed: (patientIds) => store.setLive(patientIds.includes(patientId)),
  })

  return status
}

/** The time, moving on every renderEveryMs, so the charts move on and take in live frames. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), renderEveryMs)
    return () => clearInterval(tick)
  }, [])
  return now
}

function liveNote(status: LiveStatus): string {
  switch (status) {
    case 'live':
      return 'Updating live.'
    case 'connecting':
      return 'Connecting to live updates…'
    case 'reconnecting':
      return 'Live updates paused while reconnecting: the charts may have a gap.'
    case 'limited':
      return "Live updates paused: this account is over PulseSync's live-data limits, usually from too many tabs or windows open. Close some; it will reconnect within a minute or two. The charts may have a gap."
    default:
      return 'Live updates are unavailable: the charts show history only.'
  }
}

function describe(
  key: VitalKey,
  rangeText: string,
  s: { avg: number; min: number; max: number } | null,
): string {
  const { unit, digits } = vitals[key]
  if (!s) return `${rangeText}: no readings.`
  const f = (v: number) => v.toFixed(digits)
  return `${rangeText}: average ${f(s.avg)} ${unit}, from ${f(s.min)} to ${f(s.max)} ${unit}.`
}

function describeRules(key: VitalKey, rules: Threshold[]): string {
  if (rules.length === 0) return ''
  const { unit } = vitals[key]
  const parts = rules.map((t) => {
    const bounds = [
      // As set, not rounded like readings: a bound of 92.5 % must not read as 93 %.
      typeof t.min_value === 'number' && `below ${formatValue(t.min_value)}`,
      typeof t.max_value === 'number' && `above ${formatValue(t.max_value)}`,
    ].filter(Boolean)
    const window = t.window_seconds > 0 ? ` (${t.window_seconds} s average)` : ''
    return `${t.severity} ${bounds.join(' or ')} ${unit}${window}`
  })
  return `Alerts now: ${parts.join('; ')}.`
}
