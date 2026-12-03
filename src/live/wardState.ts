import { durationMs, timestampMs } from '@bufbuild/protobuf/wkt'
import { Metric, Severity, type Alert } from '@pulsesync/schemas/pulsesync/v1/alert_pb'
import { DeviceState, type DeviceStatus } from '@pulsesync/schemas/pulsesync/v1/device_status_pb'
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
 * A patient with no frame for this long counts as disconnected, even without
 * a status from the heartbeat detector (pulsesync-backend#13), which flags a
 * device within 10 s: a status can be missed in a reconnect gap.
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

/**
 * A patient's device has stopped sending: the heartbeat detector's alert
 * (METRIC_DEVICE_CONNECTION), kept apart from the vital-sign conditions, as
 * it has no vital to observe. It ends with its AlertCleared, or once the
 * patient's devices are back (see disconnectAlert).
 */
export interface DisconnectAlert {
  id: string
  patientId: string
  metric: 'device_connection'
  severity: 'warning' | 'critical'
  /**
   * How long the device had been silent when the alert was raised; null if
   * the alert's value isn't a number of seconds (protojson accepts "NaN" and
   * "Infinity").
   */
  silentSeconds: number | null
  /**
   * When the silent device's last frame was ingested (ingest's clock), if the
   * alert says. The heartbeat detector always does; without it, only the
   * alert's AlertCleared ends it.
   */
  silentSince: number | null
  /** When this client received it. */
  receivedAt: number
}

/**
 * Seconds the alert's device has been silent by `now`, counting on from the
 * alert, rounded as the push text is; null if the alert didn't say.
 */
export function silentFor(alert: DisconnectAlert, now: number): number | null {
  if (alert.silentSeconds === null) return null
  return Math.round(alert.silentSeconds + Math.max(0, now - alert.receivedAt) / 1000)
}

interface Device {
  /** The status kept under the ordering rule (see applyStatus), if any has arrived. */
  status: { state: DeviceState; lastSeenAt: number } | null
  /**
   * Whether a frame has shown the device back since a DISCONNECTED status,
   * so a repeat of that status (same last_seen_at) doesn't flag it again.
   */
  backByFrame: boolean
  /** When the device's newest frame was ingested (ingest's clock). */
  lastIngestedAt: number | null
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
  /** One per patient, as in the workers: another device's silence replaces it. */
  disconnect: DisconnectAlert | null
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
  private readonly devices = new Map<string, Device>()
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
        this.applyStatus(data.value)
        break
      case 'alertCleared': {
        // Only disconnect alerts: vital-sign alerts still clear by the
        // workers' rule, mirrored here (see expire).
        const p = this.patients.get(data.value.patientId)
        if (p?.disconnect?.id === data.value.alertId) p.disconnect = null
        break
      }
    }
  }

  private device(id: string): Device {
    let d = this.devices.get(id)
    if (!d) {
      d = { status: null, backByFrame: false, lastIngestedAt: null }
      this.devices.set(id, d)
    }
    return d
  }

  /**
   * Keeps the device's status with the latest last_seen_at, and on a tie the
   * DISCONNECTED one: statuses can arrive out of order or more than once
   * (device_status.proto). A tied DISCONNECTED after a frame brought the
   * device back is a repeat, not a new silence (that would follow an ONLINE
   * with a later last_seen_at), so it's ignored.
   */
  private applyStatus(status: DeviceStatus) {
    const lastSeenAt = status.lastSeenAt ? timestampMs(status.lastSeenAt) : 0
    const d = this.device(status.deviceId)
    const kept = d.status
    if (
      kept === null ||
      lastSeenAt > kept.lastSeenAt ||
      (lastSeenAt === kept.lastSeenAt &&
        status.state === DeviceState.DISCONNECTED &&
        kept.state !== DeviceState.DISCONNECTED)
    ) {
      d.status = { state: status.state, lastSeenAt }
      d.backByFrame = false
    }
  }

  private disconnected(deviceId: string): boolean {
    const d = this.devices.get(deviceId)
    return d?.status?.state === DeviceState.DISCONNECTED && !d.backByFrame
  }

  private patient(id: string): PatientLive {
    let p = this.patients.get(id)
    if (!p) {
      p = { frames: [], latest: null, lastFrameAt: null, alerts: new Map(), disconnect: null }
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
    // said (one saying it's back may have been missed in a reconnect gap),
    // unless it's from no later than that status's last_seen_at: the device's
    // last frame can reach the feed after the status flagging its silence.
    // last_seen_at is capped at the worker's clock, so if ingest's clock runs
    // ahead a late last frame can still pass; the tile then falls back to
    // STALE_AFTER_MS without frames.
    const d = this.device(frame.deviceId)
    if (
      d.status?.state === DeviceState.DISCONNECTED &&
      (!frame.ingestedAt || ingestedAt > d.status.lastSeenAt)
    ) {
      d.backByFrame = true
    }
    if (frame.ingestedAt) d.lastIngestedAt = Math.max(d.lastIngestedAt ?? ingestedAt, ingestedAt)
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
    const severity = severities[alert.severity]
    if (!severity) return
    if (alert.metric === Metric.DEVICE_CONNECTION) {
      // A renotification replaces the earlier alert.
      this.patient(alert.patientId).disconnect = {
        id: alert.alertId,
        patientId: alert.patientId,
        metric: 'device_connection',
        severity,
        // A bad value mustn't break the tile, or pass for a fresh silence.
        silentSeconds: Number.isFinite(alert.value)
          ? Math.min(Math.max(alert.value, 0), 1e9)
          : null,
        silentSince: alert.hops?.ingestedAt ? timestampMs(alert.hops.ingestedAt) : null,
        receivedAt: now,
      }
      return
    }
    const metric = metricKeys[alert.metric]
    if (!metric) return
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
    return p !== undefined && (p.lastFrameAt !== null || p.alerts.size > 0 || p.disconnect !== null)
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
   * The patient's disconnect alert, unless none of their devices is
   * disconnected and each that has sent a frame has sent one since the
   * silence it's about began: they're back, though its AlertCleared hasn't
   * arrived (it may have been missed in a gap). The silent device's own late
   * last frame was ingested at that moment, so it doesn't count. A device this
   * client has never seen send doesn't hold the alert up; the alert doesn't
   * say which device it's about, so if that's the silent one, a sibling's
   * frames can hide it. A device disconnected since then (its status's
   * last_seen_at is later) has gone silent again: that silence comes with its
   * own alert, and doesn't bring this one, with its out-of-date count, back.
   */
  disconnectAlert(patientId: string, deviceIds: string[]): DisconnectAlert | null {
    const alert = this.patients.get(patientId)?.disconnect ?? null
    if (alert === null || alert.silentSince === null) return alert
    const since = alert.silentSince
    const sent = deviceIds.flatMap((id) => this.devices.get(id)?.lastIngestedAt ?? [])
    const stillSilent = (id: string) =>
      this.disconnected(id) && this.devices.get(id)!.status!.lastSeenAt <= since
    const back = !deviceIds.some(stillSilent) && sent.length > 0 && sent.every((at) => at > since)
    return back ? null : alert
  }

  /** Every patient's shown disconnect alert, given each patient's devices. */
  disconnectAlerts(deviceIdsOf: (patientId: string) => string[]): DisconnectAlert[] {
    return [...this.patients.keys()].flatMap(
      (id) => this.disconnectAlert(id, deviceIdsOf(id)) ?? [],
    )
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
    const alerts: { severity: ActiveAlert['severity'] }[] = this.alerts(patientId)
    const disconnect = this.disconnectAlert(patientId, deviceIds)
    if (disconnect) alerts.push(disconnect)
    if (alerts.some((a) => a.severity === 'critical')) return 'critical'
    if (alerts.some((a) => a.severity === 'warning')) return 'warning'
    if (liveSince === null && wasLive) return 'stale'
    if (deviceIds.length === 0) return 'no-device'
    if (deviceIds.some((id) => this.disconnected(id))) {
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
