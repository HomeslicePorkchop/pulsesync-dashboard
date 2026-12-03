import { create } from '@bufbuild/protobuf'
import { timestampFromMs } from '@bufbuild/protobuf/wkt'
import { AlertSchema, Metric, Severity } from '@pulsesync/schemas/pulsesync/v1/alert_pb'
import { TelemetryFrameSchema } from '@pulsesync/schemas/pulsesync/v1/telemetry_pb'
import { PatientHistory } from './patientHistory'
import type { Window } from './series'

const t0 = Date.parse('2026-11-13T12:00:00Z')
const all: Window = [-Infinity, Infinity]
const iso = (ms: number) => new Date(ms).toISOString()

function response(toMs: number) {
  return { from: iso(t0), to: iso(toMs), bucket_seconds: 5, points: [] }
}

function frame(patientId: string, sentMs: number, hr: number, ingestedMs?: number) {
  return create(TelemetryFrameSchema, {
    patientId,
    sentAt: timestampFromMs(sentMs),
    ingestedAt: ingestedMs === undefined ? undefined : timestampFromMs(ingestedMs),
    heartRateBpm: hr,
  })
}

function alert(id: string, metric: Metric, sentMs?: number) {
  return create(AlertSchema, {
    alertId: id,
    patientId: 'p1',
    metric,
    severity: Severity.CRITICAL,
    hops: sentMs === undefined ? undefined : { sentAt: timestampFromMs(sentMs) },
  })
}

describe('PatientHistory', () => {
  it('folds frames that arrived before the history loaded into it', () => {
    const h = new PatientHistory('p1')
    h.addFrame(frame('p1', t0 + 61_000, 80), t0 + 61_000)
    const s = h.seriesFor('1h', response(t0 + 60_000), t0)
    expect(s.columns('heart_rate', all)[1]).toEqual([80])
    // And later ones as they come.
    h.addFrame(frame('p1', t0 + 66_000, 90), t0 + 66_000)
    expect(s.columns('heart_rate', all)[1]).toEqual([80, 90])
  })

  it('makes one series per response, so frames aren’t counted twice', () => {
    const h = new PatientHistory('p1')
    h.addFrame(frame('p1', t0 + 61_000, 80), t0 + 61_000)
    const r = response(t0 + 60_000)
    expect(h.seriesFor('1h', r, t0)).toBe(h.seriesFor('1h', r, t0))
    expect(h.seriesFor('1h', r, t0).columns('heart_rate', all)[1]).toEqual([80])
  })

  it('folds buffered frames into a newly chosen range too', () => {
    const h = new PatientHistory('p1')
    h.seriesFor('1h', response(t0 + 60_000), t0)
    h.addFrame(frame('p1', t0 + 61_000, 80), t0 + 61_000)
    expect(h.seriesFor('24h', response(t0 + 60_000), t0).columns('heart_rate', all)[1]).toEqual([
      80,
    ])
  })

  it('reuses a range loaded in the last 5 minutes, kept up to date by live frames', () => {
    const h = new PatientHistory('p1')
    h.setLive(true)
    const r = response(t0 + 60_000)
    const s = h.seriesFor('1h', r, t0)
    h.seriesFor('24h', response(t0 + 60_000), t0 + 1_000)
    // Frames arriving while another range is shown, long after the buffer would keep them.
    h.addFrame(frame('p1', t0 + 61_000, 80), t0 + 61_000)
    h.addFrame(frame('p1', t0 + 240_000, 90), t0 + 240_000)
    expect(h.reusable('1h', t0 + 299_000)).toBe(r)
    expect(h.seriesFor('1h', r, t0 + 299_000)).toBe(s)
    // A gap between them, as their buckets are far apart.
    expect(s.columns('heart_rate', all)[1]).toEqual([80, null, 90])
    expect(h.reusable('1h', t0 + 300_000)).toBeNull()
    expect(h.reusable('7d', t0)).toBeNull()
  })

  it('reuses no range loaded before the live feed may have missed frames', () => {
    const h = new PatientHistory('p1')
    h.seriesFor('1h', response(t0 + 60_000), t0)
    expect(h.reusable('1h', t0)).toBeNull() // not live yet
    h.setLive(true)
    expect(h.reusable('1h', t0)).toBeNull()
    const r = response(t0 + 60_000)
    h.seriesFor('1h', r, t0)
    expect(h.reusable('1h', t0)).toBe(r)
    h.setLive(false)
    h.setLive(true)
    expect(h.reusable('1h', t0)).toBeNull()
    // Loaded again, it's reusable again.
    const again = response(t0 + 60_000)
    h.seriesFor('1h', again, t0 + 1_000)
    expect(h.reusable('1h', t0 + 1_000)).toBe(again)
  })

  it('drops ranges that won’t be reused, keeping the one shown however old', () => {
    const h = new PatientHistory('p1')
    h.setLive(true)
    const hour = h.seriesFor('1h', response(t0 + 60_000), t0)
    const day = h.seriesFor('24h', response(t0 + 60_000), t0)
    h.addFrame(frame('p1', t0 + 61_000, 80), t0 + 300_000)
    // The hour's 5 minutes are up: it's gone, and gets no more frames.
    expect(h.reusable('1h', t0 + 300_000)).toBeNull()
    expect(hour.columns('heart_rate', all)[1]).toEqual([])
    expect(day.columns('heart_rate', all)[1]).toEqual([80])
    const again = response(t0 + 60_000)
    expect(h.seriesFor('1h', again, t0 + 300_000)).not.toBe(hour)
  })

  it('keeps only the last two minutes of frames to fold in', () => {
    const h = new PatientHistory('p1')
    h.addFrame(frame('p1', t0 + 61_000, 80), t0 + 61_000)
    h.addFrame(frame('p1', t0 + 300_000, 90), t0 + 300_000)
    expect(h.seriesFor('1h', response(t0 + 60_000), t0).columns('heart_rate', all)[1]).toEqual([90])
  })

  it('ignores other patients’ frames and alerts', () => {
    const h = new PatientHistory('p1')
    h.addFrame(frame('p2', t0 + 61_000, 80), t0 + 61_000)
    h.addAlert(create(AlertSchema, { ...alert('a1', Metric.SPO2), patientId: 'p2' }), t0)
    expect(h.seriesFor('1h', response(t0 + 60_000), t0).columns('heart_rate', all)[1]).toEqual([])
    expect(h.alerts('spo2', all)).toEqual([])
  })

  it('marks alerts when their frame was sent, once each, by vital', () => {
    const h = new PatientHistory('p1')
    h.addAlert(alert('a1', Metric.SPO2, t0 + 5_000), t0 + 7_000)
    h.addAlert(alert('a1', Metric.SPO2, t0 + 5_000), t0 + 8_000) // delivered twice
    h.addAlert(alert('a2', Metric.HEART_RATE), t0 + 9_000) // no hop times: when received
    expect(h.alerts('spo2', all)).toEqual([
      { id: 'a1', at: t0 + 5_000, severity: 'critical', metric: 'spo2' },
    ])
    expect(h.alerts('heart_rate', all)).toEqual([
      { id: 'a2', at: t0 + 9_000, severity: 'critical', metric: 'heart_rate' },
    ])
    expect(h.alerts('temperature', all)).toEqual([])
  })

  it('leaves out disconnect alerts, which belong to no vital', () => {
    const h = new PatientHistory('p1')
    h.addAlert(alert('x1', Metric.DEVICE_CONNECTION, t0), t0 + 6_000)
    for (const vital of ['heart_rate', 'spo2', 'temperature'] as const) {
      expect(h.alerts(vital, all)).toEqual([])
    }
  })

  it('gives only the alerts in the window', () => {
    const h = new PatientHistory('p1')
    h.addAlert(alert('old', Metric.SPO2, t0), t0)
    h.addAlert(alert('new', Metric.SPO2, t0 + 60_000), t0 + 60_000)
    h.addAlert(alert('ahead', Metric.SPO2, t0 + 600_000), t0 + 60_000) // a device clock ahead
    expect(h.alerts('spo2', [t0 + 1, t0 + 120_000]).map((a) => a.id)).toEqual(['new'])
  })

  it('folds in buffered frames the server hadn’t received by each history’s end', () => {
    const h = new PatientHistory('p1')
    // Fast clock: sent after 60 s, received before it. Lagging: the reverse.
    h.addFrame(frame('p1', t0 + 61_000, 80, t0 + 59_000), t0 + 59_000)
    h.addFrame(frame('p1', t0 + 58_000, 90, t0 + 62_000), t0 + 62_000)
    expect(h.seriesFor('1h', response(t0 + 60_000), t0).columns('heart_rate', all)[1]).toEqual([90])
    // Loaded again later (as after an outage): the server had both by then.
    expect(h.seriesFor('1h', response(t0 + 65_000), t0).columns('heart_rate', all)[1]).toEqual([])
  })
})
