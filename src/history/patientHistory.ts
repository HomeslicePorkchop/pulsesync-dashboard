import { timestampMs } from '@bufbuild/protobuf/wkt'
import { Metric, Severity, type Alert } from '@pulsesync/schemas/pulsesync/v1/alert_pb'
import type { TelemetryFrame } from '@pulsesync/schemas/pulsesync/v1/telemetry_pb'
import type { VitalKey } from '../live/wardState'
import { HistorySeries, type Window } from './series'
import type { AlertMarker } from './VitalChart'

/**
 * Live frames kept to fold into a history that's still loading, or loaded
 * for another range: longer than a history request takes, by far.
 */
const bufferMs = 2 * 60_000
/** Frames buffered at most (several devices at the workers' 20/s cap, for bufferMs). */
const maxBuffered = 10_000
/** Alerts kept at most, newest last: a week of renotifications for every rule, with room. */
const maxAlerts = 1_000

const metricKeys: Partial<Record<Metric, VitalKey>> = {
  [Metric.HEART_RATE]: 'heart_rate',
  [Metric.SPO2]: 'spo2',
  [Metric.TEMPERATURE]: 'temperature',
}

const severities: Partial<Record<Severity, AlertMarker['severity']>> = {
  [Severity.WARNING]: 'warning',
  [Severity.CRITICAL]: 'critical',
}

type HistoryResponse = ConstructorParameters<typeof HistorySeries>[0]

/**
 * One patient's charts' data: the history for the chosen range, with live
 * frames folded in, and the alerts received since the page opened (the API
 * has no alert history yet). Live frames that arrive before a history loads
 * are buffered, then folded into it.
 */
export class PatientHistory {
  readonly patientId: string
  private readonly buffer: { frame: TelemetryFrame; receivedAt: number }[] = []
  private current: { response: HistoryResponse; series: HistorySeries } | null = null
  private readonly alertsById = new Map<string, AlertMarker & { metric: VitalKey }>()

  constructor(patientId: string) {
    this.patientId = patientId
  }

  /** The series for a loaded history, made once per response, with buffered frames folded in. */
  seriesFor(response: HistoryResponse): HistorySeries {
    if (this.current?.response !== response) {
      const series = new HistorySeries(response)
      for (const { frame } of this.buffer) series.addFrame(frame)
      this.current = { response, series }
    }
    return this.current.series
  }

  addFrame(frame: TelemetryFrame, now: number) {
    if (frame.patientId !== this.patientId) return
    this.buffer.push({ frame, receivedAt: now })
    while (
      this.buffer.length > maxBuffered ||
      (this.buffer.length > 0 && this.buffer[0].receivedAt < now - bufferMs)
    ) {
      this.buffer.shift()
    }
    this.current?.series.addFrame(frame)
  }

  /**
   * Disconnect alerts (METRIC_DEVICE_CONNECTION) are left out on purpose: the
   * charts are per vital, with no timeline to mark them on, and the ward
   * overview shows them.
   */
  addAlert(alert: Alert, now: number) {
    const metric = metricKeys[alert.metric]
    const severity = severities[alert.severity]
    if (alert.patientId !== this.patientId || !metric || !severity) return
    // On the charts' clock (the triggering frame's sent_at), if the alert says.
    const at = alert.hops?.sentAt ? timestampMs(alert.hops.sentAt) : now
    this.alertsById.set(alert.alertId, { id: alert.alertId, at, severity, metric })
    if (this.alertsById.size > maxAlerts) {
      this.alertsById.delete(this.alertsById.keys().next().value!)
    }
  }

  /** A vital's alerts in the window, as the chart shows them. */
  alerts(metric: VitalKey, [start, end]: Window): AlertMarker[] {
    return [...this.alertsById.values()].filter(
      (a) => a.metric === metric && a.at >= start && a.at <= end,
    )
  }
}
