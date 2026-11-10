import { durationMs, timestampMs } from '@bufbuild/protobuf/wkt'
import { Metric, Severity, type Alert } from '@pulsesync/schemas/pulsesync/v1/alert_pb'
import { DeviceState } from '@pulsesync/schemas/pulsesync/v1/device_status_pb'
import type { TelemetryFrame } from '@pulsesync/schemas/pulsesync/v1/telemetry_pb'
import type { Schemas } from '../api/client'
import type { LiveData } from './LiveFeed'

/**
 * How long after an alert's vital was last out of range the alert stays
 * active. Mirrors the stream workers' WORKERS_ALERT_CLEAR_AFTER (default
 * 60 s), which closes a condition this long after its last breaching frame;
 * the feed has no "cleared" event, so the dashboard works it out itself.
 */
export const ALERT_CLEAR_AFTER_MS = 60_000
/**
 * A patient with no frame for this long counts as disconnected, until the
 * heartbeat detector (pulsesync-backend#13) sends device status itself; its
 * spec flags a device within 10 s.
 */
export const STALE_AFTER_MS = 10_000
/**
 * Frames kept per patient: at least the longest default rule window (30 s,
 * migration 000003) with room to spare, and more while an alert with a
 * longer window is active.
 */
const minKeepMs = 60_000
/**
 * Readings per second kept at most, per vital, as the workers size their
 * windows (maxRate in internal/workers/window.go, per patient and vital).
 * A frame carries up to all three vitals, so frames are capped at three times
 * that: enough for one device per vital.
 */
const maxRate = 20
const vitalsPerFrame = 3

export type TileState =
  'critical' | 'warning' | 'stale' | 'disconnected' | 'normal' | 'waiting' | 'no-device'

type Threshold = Schemas['Threshold']

export type VitalKey = 'heart_rate' | 'spo2' | 'temperature'

export interface Vitals {
  heart_rate?: number
  spo2?: number
  temperature?: number
}

export interface ActiveAlert {
  id: string
  patientId: string
  metric: VitalKey
  severity: 'warning' | 'critical'
  value: number
  threshold: number
  /** True if the rule alerts above the threshold, false below. */
  above: boolean
  /** 0 for an instant rule; otherwise the window the rule averages over. */
  windowMs: number
  /** When this client received it. */
  receivedAt: number
  /** When this client last saw the vital out of range (or received the alert). */
  lastBreachAt: number
  /**
   * The rule's bounds, once fetched: a rule can have both (heart rate below 40
   * or above 150), and either keeps its condition open. Until then, only the
   * side the alert crossed is known.
   */
  bounds: { min: number | null; max: number | null } | null
}

interface Frame extends Vitals {
  /** Ingest's clock, which the workers order windows by. */
  ingestedAt: number
}

interface PatientLive {
  frames: Frame[]
  latest: Vitals | null
  /** When this client last received a frame, by its own clock. */
  lastFrameAt: number | null
  alerts: Map<string, ActiveAlert>
}

const metricKeys: Partial<Record<Metric, VitalKey>> = {
  [Metric.HEART_RATE]: 'heart_rate',
  [Metric.SPO2]: 'spo2',
  [Metric.TEMPERATURE]: 'temperature',
}

const severities: Partial<Record<Severity, ActiveAlert['severity']>> = {
  [Severity.WARNING]: 'warning',
  [Severity.CRITICAL]: 'critical',
}

/**
 * The live state of a ward's patients, built from live-feed events: each
 * patient's latest vitals, active alerts and connection. Time is passed in,
 * so it's deterministic to test.
 */
export class WardState {
  private readonly patients = new Map<string, PatientLive>()
  private readonly deviceStates = new Map<string, DeviceState>()
  /**
   * Since when frames have arrived without a gap (the feed's last reconnect),
   * by this client's clock. Window averages over a gap are this client's
   * blind spot, not the patient's.
   */
  private collectingSince = 0

  apply(data: LiveData, now: number) {
    switch (data.case) {
      case 'telemetry':
        this.applyFrame(data.value, now)
        break
      case 'alert':
        this.applyAlert(data.value, now)
        break
      case 'deviceStatus':
        this.deviceStates.set(data.value.deviceId, data.value.state)
        break
    }
  }

  private patient(id: string): PatientLive {
    let p = this.patients.get(id)
    if (!p) {
      p = { frames: [], latest: null, lastFrameAt: null, alerts: new Map() }
      this.patients.set(id, p)
    }
    return p
  }

  private applyFrame(frame: TelemetryFrame, now: number) {
    const p = this.patient(frame.patientId)
    const vitals: Vitals = {
      heart_rate: frame.heartRateBpm,
      spo2: frame.spo2Percent,
      temperature: frame.temperatureCelsius,
    }
    const ingestedAt = frame.ingestedAt ? timestampMs(frame.ingestedAt) : now
    p.latest = vitals
    p.lastFrameAt = now
    // A frame from a device means it's connected, whatever an earlier status
    // said (one saying it's back may have been missed in a reconnect gap).
    if (this.deviceStates.get(frame.deviceId) === DeviceState.DISCONNECTED) {
      this.deviceStates.delete(frame.deviceId)
    }
    p.frames.push({ ...vitals, ingestedAt })
    const keep = Math.max(minKeepMs, ...[...p.alerts.values()].map((a) => a.windowMs))
    const first = p.frames.findIndex((f) => f.ingestedAt >= ingestedAt - keep)
    if (first > 0) p.frames.splice(0, first)
    const maxFrames = Math.ceil((keep / 1000) * maxRate * vitalsPerFrame)
    if (p.frames.length > maxFrames) p.frames.splice(0, p.frames.length - maxFrames)

    // Like the workers, a frame keeps an alert's condition open if its vital
    // (averaged over the rule's window, for a windowed rule) is still out of
    // range. A frame without that vital neither breaches nor clears.
    for (const alert of p.alerts.values()) {
      const observed = observe(p.frames, alert.metric, alert.windowMs, ingestedAt)
      if (observed === undefined) {
        // Too little of the window to judge. If that's because this client
        // hasn't been receiving for long enough (it just connected, or
        // reconnected after a gap), the workers may well still see a breach:
        // keep the alert rather than let it clear on missing data.
        if (alert.windowMs > 0 && now - this.collectingSince < minCoverage * alert.windowMs) {
          alert.lastBreachAt = now
        }
        continue
      }
      if (breaches(alert, observed)) alert.lastBreachAt = now
    }
  }

  private applyAlert(alert: Alert, now: number) {
    const metric = metricKeys[alert.metric]
    const severity = severities[alert.severity]
    if (!metric || !severity) return
    const windowMs = alert.window ? durationMs(alert.window) : 0
    const p = this.patient(alert.patientId)
    // One condition per metric, severity and window, as in the workers; a
    // renotification replaces the earlier alert.
    p.alerts.set(`${metric}:${severity}:${windowMs}`, {
      id: alert.alertId,
      patientId: alert.patientId,
      metric,
      severity,
      value: alert.value,
      threshold: alert.threshold,
      above: alert.value > alert.threshold,
      windowMs,
      receivedAt: now,
      lastBreachAt: now,
      // Only rules fetched after this alert arrived can be trusted for it
      // (see setRules), so a new alert always asks for them.
      bounds: null,
    })
  }

  /**
   * The patient's effective rules (GET /v1/patients/{id}/thresholds), as
   * requested at `requestedAt`, for alerts' bounds. They're applied only to
   * alerts that had arrived by then: a rule edited later (either bound) could
   * have opened an alert that arrived after, and these rules wouldn't show it.
   */
  setRules(patientId: string, rules: Threshold[], requestedAt: number) {
    const p = this.patients.get(patientId)
    if (!p) return
    for (const a of p.alerts.values()) {
      if (a.receivedAt <= requestedAt) a.bounds = boundsFor(rules, a)
    }
  }

  /**
   * Whether the patient's rules should be fetched: an active alert has no
   * bounds yet (it arrived after the last fetch, or didn't match it because
   * its rule was changed).
   */
  needsRules(patientId: string): boolean {
    const p = this.patients.get(patientId)
    return p !== undefined && [...p.alerts.values()].some((a) => a.bounds === null)
  }

  /**
   * The feed is back after a gap. Alerts' clear clocks restart from now:
   * while it was down nothing could show a vital back in range, and the
   * workers may still hold the condition open (repeats are suppressed for up
   * to 5 min). Call expire only while the feed is up.
   */
  resume(now: number) {
    this.collectingSince = now
    for (const p of this.patients.values()) {
      // Frames from before the gap would average over it as if it weren't
      // there; start windows again from fresh data (missing data holds an
      // alert, see applyFrame).
      p.frames = []
      for (const a of p.alerts.values()) a.lastBreachAt = Math.max(a.lastBreachAt, now)
    }
  }

  /** How many frames are kept for the patient (for tests of the bound). */
  bufferedFrames(patientId: string): number {
    return this.patients.get(patientId)?.frames.length ?? 0
  }

  /** Whether any event has arrived for the patient, so the feed covers them. */
  seen(patientId: string): boolean {
    const p = this.patients.get(patientId)
    return p !== undefined && (p.lastFrameAt !== null || p.alerts.size > 0)
  }

  /** Drops alerts whose vital has been back in range for ALERT_CLEAR_AFTER_MS. */
  expire(now: number) {
    for (const p of this.patients.values()) {
      for (const [key, alert] of p.alerts) {
        if (now - alert.lastBreachAt >= ALERT_CLEAR_AFTER_MS) p.alerts.delete(key)
      }
    }
  }

  latest(patientId: string): Vitals | null {
    return this.patients.get(patientId)?.latest ?? null
  }

  alerts(patientId: string): ActiveAlert[] {
    return [...(this.patients.get(patientId)?.alerts.values() ?? [])]
  }

  allAlerts(): ActiveAlert[] {
    return [...this.patients.values()].flatMap((p) => [...p.alerts.values()])
  }

  /**
   * A patient's tile state. `liveSince` is when the feed (re)connected, or
   * null while it's down: frames stop then because of our connection, not the
   * patient's devices, so nobody is marked disconnected for it, and once the
   * feed has been up (`wasLive`) the tile is out of date rather than normal.
   * Alerts always show.
   */
  tileState(
    patientId: string,
    deviceIds: string[],
    now: number,
    liveSince: number | null,
    wasLive = false,
  ): TileState {
    const alerts = this.alerts(patientId)
    if (alerts.some((a) => a.severity === 'critical')) return 'critical'
    if (alerts.some((a) => a.severity === 'warning')) return 'warning'
    if (liveSince === null && wasLive) return 'stale'
    if (deviceIds.length === 0) return 'no-device'
    if (deviceIds.some((id) => this.deviceStates.get(id) === DeviceState.DISCONNECTED)) {
      return 'disconnected'
    }
    const lastFrameAt = this.patients.get(patientId)?.lastFrameAt ?? null
    if (liveSince !== null && now - Math.max(lastFrameAt ?? 0, liveSince) >= STALE_AFTER_MS) {
      return 'disconnected'
    }
    return lastFrameAt === null ? 'waiting' : 'normal'
  }
}

/** Whether an observed value breaches the alert's rule, as the workers' Rule.breach decides (exclusive bounds). */
function breaches(alert: ActiveAlert, v: number): boolean {
  if (alert.bounds) {
    const { min, max } = alert.bounds
    return (min !== null && v < min) || (max !== null && v > max)
  }
  return alert.above ? v > alert.threshold : v < alert.threshold
}

/**
 * The bounds of the rule an alert came from, matched as the workers key
 * conditions (metric, severity, window), if they agree with the threshold the
 * alert says it crossed. If they don't, the rule changed after these rules
 * were fetched: null, so the alert's own side counts until they're fetched
 * again.
 */
function boundsFor(rules: Threshold[], alert: ActiveAlert): ActiveAlert['bounds'] {
  const rule = rules.find(
    (r) =>
      r.metric === alert.metric &&
      r.severity === alert.severity &&
      r.window_seconds * 1000 === alert.windowMs,
  )
  if (!rule) return null
  const crossed = alert.above ? rule.max_value : rule.min_value
  if (crossed !== alert.threshold) return null
  return { min: rule.min_value, max: rule.max_value }
}

/**
 * The workers average a window only once its samples span at least this
 * fraction of it (minCoverage in pulsesync-backend internal/workers/rules.go).
 */
const minCoverage = 0.8

/**
 * The vital as a rule sees it at `at`: the frame's own reading, or the
 * average over the window [at - window, at], as the workers' `average`
 * computes it; undefined if there's no reading or too little of the window.
 */
function observe(
  frames: Frame[],
  metric: VitalKey,
  windowMs: number,
  at: number,
): number | undefined {
  if (windowMs === 0) return frames[frames.length - 1]?.[metric]
  let sum = 0
  let n = 0
  let oldest = Infinity
  for (const f of frames) {
    const v = f[metric]
    if (v === undefined || f.ingestedAt < at - windowMs || f.ingestedAt > at) continue
    oldest = Math.min(oldest, f.ingestedAt)
    sum += v
    n++
  }
  if (n === 0 || at - oldest < minCoverage * windowMs) return undefined
  return sum / n
}
