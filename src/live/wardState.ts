import { durationMs, timestampMs } from '@bufbuild/protobuf/wkt'
import {
  Metric,
  Severity,
  type Alert,
  type AlertCleared,
} from '@pulsesync/schemas/pulsesync/v1/alert_pb'
import { DeviceState, type DeviceStatus } from '@pulsesync/schemas/pulsesync/v1/device_status_pb'
import type { TelemetryFrame } from '@pulsesync/schemas/pulsesync/v1/telemetry_pb'
import type { LiveData } from './LiveFeed'

/**
 * A patient with no frame for this long counts as disconnected, even without
 * a status from the heartbeat detector (pulsesync-backend#13), which flags a
 * device within 10 s: a status can be missed in a reconnect gap.
 */
export const STALE_AFTER_MS = 10_000

export type TileState =
  'critical' | 'warning' | 'stale' | 'disconnected' | 'normal' | 'waiting' | 'no-device'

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
  /**
   * When the alert was raised, by this client's clock: when it arrived, or for
   * one already open when the feed subscribed, its detected_at (never later
   * than its arrival).
   */
  raisedAt: number
  /** The rules engine's detected_at (the worker's clock), if the alert says. */
  detectedAt: number | null
}

/**
 * A patient's device has stopped sending: the heartbeat detector's alert
 * (METRIC_DEVICE_CONNECTION), kept apart from the vital-sign conditions, as
 * it has no vital. Like them, it ends with its AlertCleared.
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
  /** As for ActiveAlert. */
  raisedAt: number
  detectedAt: number | null
}

/**
 * Seconds the alert's device has been silent by `now`, counting on from when
 * the alert was raised, rounded as the push text is; null if the alert didn't
 * say.
 */
export function silentFor(alert: DisconnectAlert, now: number): number | null {
  if (alert.silentSeconds === null) return null
  return Math.round(alert.silentSeconds + Math.max(0, now - alert.raisedAt) / 1000)
}

interface Device {
  /** The status kept under the ordering rule (see applyStatus), if any has arrived. */
  status: { state: DeviceState; lastSeenAt: number } | null
  /**
   * Whether a frame has shown the device back since a DISCONNECTED status,
   * so a repeat of that status (same last_seen_at) doesn't flag it again.
   */
  backByFrame: boolean
}

interface PatientLive {
  latest: Vitals | null
  /** When this client last received a frame, by its own clock. */
  lastFrameAt: number | null
  /** Each open condition's latest alert, by condition (see conditionKey). */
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
 * patient's latest vitals, open alerts and connection. Alerts are the
 * server's: the subscribe reply's open alerts, then each alert and its
 * AlertCleared. Time is passed in, so it's deterministic to test.
 */
export class WardState {
  private readonly patients = new Map<string, PatientLive>()
  private readonly devices = new Map<string, Device>()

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
      case 'alertCleared':
        this.applyCleared(data.value)
        break
    }
  }

  /**
   * The subscribe reply's open alerts, the latest of each open condition of
   * the covered patients. They replace every alert held: one missed in a
   * reconnect gap may have closed since. Events after the reply are newer.
   */
  replaceAlerts(openAlerts: Alert[], now: number) {
    for (const p of this.patients.values()) {
      p.alerts.clear()
      p.disconnect = null
    }
    for (const a of openAlerts) {
      const detectedAt = detectedAtOf(a)
      this.applyAlert(a, now, Math.min(now, detectedAt ?? now))
    }
  }

  private device(id: string): Device {
    let d = this.devices.get(id)
    if (!d) {
      d = { status: null, backByFrame: false }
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
      p = { latest: null, lastFrameAt: null, alerts: new Map(), disconnect: null }
      this.patients.set(id, p)
    }
    return p
  }

  private applyFrame(frame: TelemetryFrame, now: number) {
    const p = this.patient(frame.patientId)
    p.latest = {
      heart_rate: frame.heartRateBpm,
      spo2: frame.spo2Percent,
      temperature: frame.temperatureCelsius,
    }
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
      (!frame.ingestedAt || timestampMs(frame.ingestedAt) > d.status.lastSeenAt)
    ) {
      d.backByFrame = true
    }
  }

  /**
   * Opens the alert's condition, or replaces its latest alert (a
   * renotification), unless the alert held was detected after it: alerts and
   * clears travel apart, so an alert can land after a newer one of its
   * condition. The server then sends that alert's clear again after it, which
   * changes nothing here.
   */
  private applyAlert(alert: Alert, now: number, raisedAt = now) {
    const severity = severities[alert.severity]
    if (!severity) return
    const detectedAt = detectedAtOf(alert)
    const p = this.patient(alert.patientId)
    if (alert.metric === Metric.DEVICE_CONNECTION) {
      if (!supersedes(detectedAt, p.disconnect)) return
      p.disconnect = {
        id: alert.alertId,
        patientId: alert.patientId,
        metric: 'device_connection',
        severity,
        // A bad value mustn't break the tile, or pass for a fresh silence.
        silentSeconds: Number.isFinite(alert.value)
          ? Math.min(Math.max(alert.value, 0), 1e9)
          : null,
        raisedAt,
        detectedAt,
      }
      return
    }
    const metric = metricKeys[alert.metric]
    if (!metric) return
    const windowMs = alert.window ? durationMs(alert.window) : 0
    const key = conditionKey(metric, severity, windowMs)
    if (!supersedes(detectedAt, p.alerts.get(key))) return
    p.alerts.set(key, {
      id: alert.alertId,
      patientId: alert.patientId,
      metric,
      severity,
      value: alert.value,
      threshold: alert.threshold,
      above: alert.value > alert.threshold,
      windowMs,
      raisedAt,
      detectedAt,
    })
  }

  /** Closes the condition the clear names, if it names its latest alert; otherwise nothing. */
  private applyCleared(clear: AlertCleared) {
    const p = this.patients.get(clear.patientId)
    if (!p) return
    if (p.disconnect?.id === clear.alertId) {
      p.disconnect = null
      return
    }
    for (const [key, a] of p.alerts) {
      if (a.id === clear.alertId) p.alerts.delete(key)
    }
  }

  /** Whether any event has arrived for the patient, so the feed covers them. */
  seen(patientId: string): boolean {
    const p = this.patients.get(patientId)
    return p !== undefined && (p.lastFrameAt !== null || p.alerts.size > 0 || p.disconnect !== null)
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

  /** The patient's disconnect alert, until its AlertCleared. */
  disconnectAlert(patientId: string): DisconnectAlert | null {
    return this.patients.get(patientId)?.disconnect ?? null
  }

  /** Every patient's disconnect alert. */
  disconnectAlerts(): DisconnectAlert[] {
    return [...this.patients.values()].flatMap((p) => p.disconnect ?? [])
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
    const disconnect = this.disconnectAlert(patientId)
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

/** A patient's alert condition, as the workers key it: metric, severity and window. */
function conditionKey(metric: VitalKey, severity: ActiveAlert['severity'], windowMs: number) {
  return `${metric}:${severity}:${windowMs}`
}

function detectedAtOf(alert: Alert): number | null {
  return alert.hops?.detectedAt ? timestampMs(alert.hops.detectedAt) : null
}

/**
 * Whether an alert detected at `detectedAt` may replace `held` as its
 * condition's latest: unless both say when they were detected and it was
 * earlier.
 */
function supersedes(
  detectedAt: number | null,
  held: { detectedAt: number | null } | null | undefined,
): boolean {
  return !held || held.detectedAt === null || detectedAt === null || detectedAt >= held.detectedAt
}
