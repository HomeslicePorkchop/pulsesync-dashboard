import { fromJsonString } from '@bufbuild/protobuf'
import { AlertSchema, type Alert } from '@pulsesync/schemas/pulsesync/v1/alert_pb'
import { LiveEventSchema } from '@pulsesync/schemas/pulsesync/v1/live_pb'
import type { LiveData } from './LiveFeed'
import { STALE_AFTER_MS, WardState, silentFor } from './wardState'

const t0 = Date.parse('2026-11-10T12:00:00Z')
const second = 1000

/** A live event as the feed delivers it, from protojson. */
function event(json: object): LiveData {
  return fromJsonString(LiveEventSchema, JSON.stringify(json)).event as LiveData
}

function frame(
  at: number,
  vitals: { hr?: number; spo2?: number; temp?: number },
  patientId = 'p1',
  deviceId = 'd1',
) {
  return event({
    telemetry: {
      deviceId,
      patientId,
      heartRateBpm: vitals.hr,
      spo2Percent: vitals.spo2,
      temperatureCelsius: vitals.temp,
      ingestedAt: new Date(at).toISOString(),
    },
  })
}

interface AlertOptions {
  metric?: string
  severity?: string
  value: number
  threshold: number
  window?: string
  patientId?: string
  /** The rules engine's detected_at. */
  detectedAt?: number
}

function alertJson(id: string, opts: AlertOptions) {
  return {
    alertId: id,
    patientId: opts.patientId ?? 'p1',
    metric: opts.metric ?? 'METRIC_SPO2',
    severity: opts.severity ?? 'SEVERITY_CRITICAL',
    value: opts.value,
    threshold: opts.threshold,
    window: opts.window,
    hops:
      opts.detectedAt === undefined
        ? undefined
        : { detectedAt: new Date(opts.detectedAt).toISOString() },
  }
}

function alert(id: string, opts: AlertOptions) {
  return event({ alert: alertJson(id, opts) })
}

/** An alert as it comes in a subscribe reply's openAlerts. */
function openAlert(id: string, opts: AlertOptions): Alert {
  return fromJsonString(AlertSchema, JSON.stringify(alertJson(id, opts)))
}

const devices = ['d1']

function status(state: 'ONLINE' | 'DISCONNECTED', lastSeenAt: number, deviceId = 'd1') {
  return event({
    deviceStatus: {
      deviceId,
      state: `DEVICE_STATE_${state}`,
      lastSeenAt: new Date(lastSeenAt).toISOString(),
    },
  })
}

/** A heartbeat detector alert: the device silent `value` s. */
function disconnectAlert(id: string, value: number | string, detectedAt?: number) {
  return alert(id, {
    metric: 'METRIC_DEVICE_CONNECTION',
    severity: 'SEVERITY_WARNING',
    value: value as number,
    threshold: 5,
    detectedAt,
  })
}

function cleared(id: string, metric = 'METRIC_DEVICE_CONNECTION', severity = 'SEVERITY_WARNING') {
  return event({ alertCleared: { alertId: id, patientId: 'p1', metric, severity } })
}

describe('WardState', () => {
  it('keeps the latest vitals and shows a patient with data as normal', () => {
    const s = new WardState()
    expect(s.tileState('p1', devices, t0, t0)).toBe('waiting')
    s.apply(frame(t0, { hr: 72, spo2: 98 }), t0)
    s.apply(frame(t0 + second, { hr: 75 }), t0 + second)
    expect(s.latest('p1')).toEqual({ heart_rate: 75, spo2: undefined, temperature: undefined })
    expect(s.tileState('p1', devices, t0 + second, t0)).toBe('normal')
  })

  it('shows an alert’s severity, critical over warning', () => {
    const s = new WardState()
    s.apply(alert('w', { severity: 'SEVERITY_WARNING', value: 93, threshold: 94 }), t0)
    expect(s.tileState('p1', devices, t0, t0)).toBe('warning')
    s.apply(alert('c', { value: 85, threshold: 90 }), t0)
    expect(s.tileState('p1', devices, t0, t0)).toBe('critical')
    expect(s.allAlerts().map((a) => a.id)).toEqual(['w', 'c'])
  })

  it('replaces an alert when the condition renotifies', () => {
    const s = new WardState()
    s.apply(alert('first', { value: 85, threshold: 90 }), t0)
    s.apply(alert('second', { value: 84, threshold: 90 }), t0 + 5 * 60 * second)
    expect(s.allAlerts().map((a) => a.id)).toEqual(['second'])
  })

  it('keeps an alert open while its vital is back in range, until its alertCleared', () => {
    const s = new WardState()
    s.apply(alert('a', { value: 85, threshold: 90 }), t0)
    for (let i = 1; i <= 120; i++) s.apply(frame(t0 + i * second, { spo2: 97 }), t0 + i * second)
    expect(s.alerts('p1').map((a) => a.id)).toEqual(['a'])
    s.apply(cleared('a', 'METRIC_SPO2', 'SEVERITY_CRITICAL'), t0 + 121 * second)
    expect(s.alerts('p1')).toHaveLength(0)
    expect(s.tileState('p1', devices, t0 + 121 * second, t0)).toBe('normal')
  })

  it('ignores a clear that names an earlier alert of the condition', () => {
    const s = new WardState()
    s.apply(alert('first', { value: 85, threshold: 90 }), t0)
    s.apply(alert('second', { value: 84, threshold: 90 }), t0 + 5 * 60 * second)
    s.apply(cleared('first', 'METRIC_SPO2', 'SEVERITY_CRITICAL'), t0 + 5 * 60 * second)
    expect(s.alerts('p1').map((a) => a.id)).toEqual(['second'])
  })

  it('closes only the condition the clear names', () => {
    const s = new WardState()
    s.apply(alert('w', { severity: 'SEVERITY_WARNING', value: 93, threshold: 94 }), t0)
    s.apply(alert('c', { value: 85, threshold: 90 }), t0)
    s.apply(cleared('c', 'METRIC_SPO2', 'SEVERITY_CRITICAL'), t0 + second)
    expect(s.alerts('p1').map((a) => a.id)).toEqual(['w'])
    expect(s.tileState('p1', devices, t0 + second, t0)).toBe('warning')
  })

  it('ends closed when an alert arrives after its own clear and the clear comes again', () => {
    const s = new WardState()
    s.apply(cleared('a', 'METRIC_SPO2', 'SEVERITY_CRITICAL'), t0)
    s.apply(alert('a', { value: 85, threshold: 90 }), t0 + 100)
    s.apply(cleared('a', 'METRIC_SPO2', 'SEVERITY_CRITICAL'), t0 + 100)
    expect(s.alerts('p1')).toHaveLength(0)
  })

  it('ends closed when a renotify arrives after its own clear, replacing the alert held', () => {
    const s = new WardState()
    s.apply(alert('a0', { value: 85, threshold: 90, detectedAt: t0 }), t0)
    // a1's clear overtakes a1 itself: it doesn't name the latest alert yet.
    s.apply(cleared('a1', 'METRIC_SPO2', 'SEVERITY_CRITICAL'), t0 + 300 * second)
    expect(s.alerts('p1').map((a) => a.id)).toEqual(['a0'])
    s.apply(
      alert('a1', { value: 84, threshold: 90, detectedAt: t0 + 300 * second }),
      t0 + 301 * second,
    )
    expect(s.alerts('p1').map((a) => a.id)).toEqual(['a1'])
    s.apply(cleared('a1', 'METRIC_SPO2', 'SEVERITY_CRITICAL'), t0 + 301 * second)
    expect(s.alerts('p1')).toHaveLength(0)
  })

  it('doesn’t let an older alert landing late replace a newer one of its condition', () => {
    const s = new WardState()
    // a1 was cleared and a2 reopened the condition; a1 lands after a2, then its clear again.
    s.apply(alert('a2', { value: 84, threshold: 90, detectedAt: t0 + 90 * second }), t0)
    s.apply(alert('a1', { value: 85, threshold: 90, detectedAt: t0 }), t0 + second)
    s.apply(cleared('a1', 'METRIC_SPO2', 'SEVERITY_CRITICAL'), t0 + second)
    expect(s.alerts('p1').map((a) => a.id)).toEqual(['a2'])
  })

  it('marks a patient disconnected after 10 s without a frame, but only while the feed is up', () => {
    const s = new WardState()
    s.apply(frame(t0, { hr: 72 }), t0)
    expect(s.tileState('p1', devices, t0 + STALE_AFTER_MS - 1, t0)).toBe('normal')
    expect(s.tileState('p1', devices, t0 + STALE_AFTER_MS, t0)).toBe('disconnected')
    // Feed down: our connection, not the device, so not disconnected.
    expect(s.tileState('p1', devices, t0 + 60 * second, null)).toBe('normal')
    // Feed back: counts from when it reconnected.
    const back = t0 + 60 * second
    expect(s.tileState('p1', devices, back + STALE_AFTER_MS - 1, back)).toBe('normal')
    // A patient who never sent anything goes from waiting to disconnected.
    expect(s.tileState('p2', ['d2'], t0 + 1, t0)).toBe('waiting')
    expect(s.tileState('p2', ['d2'], t0 + STALE_AFTER_MS, t0)).toBe('disconnected')
  })

  it('uses device status from the heartbeat detector', () => {
    const s = new WardState()
    s.apply(frame(t0, { hr: 72 }), t0)
    s.apply(status('DISCONNECTED', t0), t0)
    expect(s.tileState('p1', devices, t0, t0)).toBe('disconnected')
    s.apply(status('ONLINE', t0 + 9 * second), t0)
    expect(s.tileState('p1', devices, t0, t0)).toBe('normal')
  })

  it('still shows an alert for a disconnected patient, and patients without devices', () => {
    const s = new WardState()
    s.apply(alert('a', { value: 85, threshold: 90 }), t0)
    expect(s.tileState('p1', devices, t0 + 30 * second, t0)).toBe('critical')
    expect(s.tileState('p3', [], t0, t0)).toBe('no-device')
  })

  it('shows tiles as out of date while the feed is down after being up', () => {
    const s = new WardState()
    s.apply(frame(t0, { hr: 72 }), t0)
    expect(s.tileState('p1', devices, t0, null, true)).toBe('stale')
    // Before the first connection, there's nothing to be out of date.
    expect(s.tileState('p1', devices, t0, null, false)).toBe('normal')
    s.apply(alert('a', { value: 82, threshold: 90 }), t0)
    expect(s.tileState('p1', devices, t0, null, true)).toBe('critical')
  })

  it('treats a frame after a disconnected status as the device being back', () => {
    const s = new WardState()
    s.apply(event({ deviceStatus: { deviceId: 'd1', state: 'DEVICE_STATE_DISCONNECTED' } }), t0)
    expect(s.tileState('p1', devices, t0, t0)).toBe('disconnected')
    s.apply(frame(t0 + second, { hr: 72 }), t0 + second)
    expect(s.tileState('p1', devices, t0 + second, t0)).toBe('normal')
  })

  it('knows which patients the feed has sent anything for', () => {
    const s = new WardState()
    expect(s.seen('p1')).toBe(false)
    s.apply(frame(t0, { hr: 72 }), t0)
    expect(s.seen('p1')).toBe(true)
  })

  describe('open alerts on subscribe', () => {
    it('shows conditions already open straight away, aged from when they were detected', () => {
      const s = new WardState()
      const now = t0 + 4 * 60 * second
      s.replaceAlerts(
        ['p1', 'p2'],
        [
          openAlert('a', { value: 85, threshold: 90, detectedAt: t0 }),
          openAlert('x', {
            metric: 'METRIC_DEVICE_CONNECTION',
            severity: 'SEVERITY_WARNING',
            value: 6,
            threshold: 5,
            detectedAt: t0,
            patientId: 'p2',
          }),
        ],
        now,
      )
      expect(s.tileState('p1', devices, now, now)).toBe('critical')
      expect(s.alerts('p1')[0]).toMatchObject({ id: 'a', raisedAt: t0 })
      expect(s.tileState('p2', ['d2'], now, now)).toBe('warning')
      expect(silentFor(s.disconnectAlert('p2', ['d2'])!, now)).toBe(246)
    })

    it('replaces the alerts held for the patients it covers, vital-sign and disconnect', () => {
      const s = new WardState()
      s.apply(alert('gone', { value: 85, threshold: 90 }), t0)
      s.apply(disconnectAlert('x-gone', 6), t0)
      s.apply(alert('new', { metric: 'METRIC_HEART_RATE', value: 160, threshold: 150 }), t0)
      s.replaceAlerts(
        ['p1'],
        [openAlert('new', { metric: 'METRIC_HEART_RATE', value: 160, threshold: 150 })],
        t0 + 60 * second,
      )
      expect(s.allAlerts().map((a) => a.id)).toEqual(['new'])
      expect(s.disconnectAlerts(() => devices)).toEqual([])
    })

    it('keeps an alert still open as it is, aged from when it arrived', () => {
      const s = new WardState()
      s.apply(alert('a', { value: 85, threshold: 90, detectedAt: t0 - 60 * second }), t0)
      s.replaceAlerts(
        ['p1'],
        [openAlert('a', { value: 85, threshold: 90, detectedAt: t0 - 60 * second })],
        t0 + 60 * second,
      )
      expect(s.alerts('p1')[0]).toMatchObject({ id: 'a', raisedAt: t0 })
    })

    it('drops the alerts of patients it doesn’t cover, who have left the subscription', () => {
      const s = new WardState()
      s.apply(alert('kept', { value: 85, threshold: 90 }), t0)
      s.apply(alert('other', { value: 85, threshold: 90, patientId: 'p2' }), t0)
      s.apply(
        alert('x-other', {
          metric: 'METRIC_DEVICE_CONNECTION',
          severity: 'SEVERITY_WARNING',
          value: 6,
          threshold: 5,
          patientId: 'p2',
        }),
        t0,
      )
      s.replaceAlerts(
        ['p1'],
        [
          openAlert('kept', { value: 85, threshold: 90 }),
          openAlert('stray', { value: 85, threshold: 90, patientId: 'p3' }),
        ],
        t0 + 60 * second,
      )
      expect(s.allAlerts().map((a) => a.id)).toEqual(['kept'])
      expect(s.disconnectAlert('p2', ['d2'])).toBeNull()
    })

    it('forgets the patients it doesn’t cover until an event for them arrives', () => {
      const s = new WardState()
      s.apply(frame(t0, { hr: 72 }, 'p2', 'd2'), t0)
      s.replaceAlerts(['p1'], [], t0 + 60 * second)
      expect(s.seen('p2')).toBe(false)
      expect(s.latest('p2')).toBeNull()
      s.apply(frame(t0 + 61 * second, { hr: 73 }, 'p2', 'd2'), t0 + 61 * second)
      expect(s.seen('p2')).toBe(true)
    })

    it('keeps a disconnect it lists as it is, and takes one it lists again after its clear afresh', () => {
      const s = new WardState()
      s.apply(status('DISCONNECTED', t0), t0 + 6 * second)
      s.apply(disconnectAlert('x1', 6, t0 + 6 * second), t0 + 6 * second)
      const listed = openAlert('x1', {
        metric: 'METRIC_DEVICE_CONNECTION',
        severity: 'SEVERITY_WARNING',
        value: 6,
        threshold: 5,
        detectedAt: t0 + 6 * second,
      })
      s.replaceAlerts(['p1'], [listed], t0 + 60 * second)
      expect(s.disconnectAlert('p1', devices)).toMatchObject({ raisedAt: t0 + 6 * second })
      expect(silentFor(s.disconnectAlert('p1', devices)!, t0 + 60 * second)).toBe(60)

      // Cleared (say, the clear went before the device's return), then still open on the server.
      s.apply(cleared('x1'), t0 + 70 * second)
      expect(silentFor(s.disconnectAlert('p1', devices)!, t0 + 70 * second)).toBeNull()
      s.replaceAlerts(['p1'], [listed], t0 + 80 * second)
      expect(silentFor(s.disconnectAlert('p1', devices)!, t0 + 80 * second)).toBe(80)
    })

    it('keeps a disconnect it doesn’t list while another device is still silent', () => {
      // d2 went silent, then d1, whose alert replaced d2's; d1 comes back
      // while the feed is down, and its clear is missed.
      const s = new WardState()
      s.apply(status('DISCONNECTED', t0, 'd2'), t0 + 6 * second)
      s.apply(status('DISCONNECTED', t0 + 10 * second, 'd1'), t0 + 16 * second)
      s.apply(disconnectAlert('x1', 6), t0 + 16 * second)
      s.apply(status('ONLINE', t0 + 30 * second, 'd1'), t0 + 30 * second)
      s.replaceAlerts(['p1'], [], t0 + 40 * second)
      const a = s.disconnectAlert('p1', ['d1', 'd2'])
      expect(a).toMatchObject({ id: 'x1', silentSeconds: null })
      expect(s.tileState('p1', ['d1', 'd2'], t0 + 40 * second, t0 + 40 * second)).toBe('warning')
      // Until d2 is back too.
      s.apply(status('ONLINE', t0 + 50 * second, 'd2'), t0 + 50 * second)
      expect(s.disconnectAlert('p1', ['d1', 'd2'])).toBeNull()
    })

    it('never ages an alert from a detected_at ahead of this client’s clock', () => {
      const s = new WardState()
      s.replaceAlerts(
        ['p1'],
        [openAlert('a', { value: 85, threshold: 90, detectedAt: t0 + second })],
        t0,
      )
      expect(s.alerts('p1')[0].raisedAt).toBe(t0)
    })
  })

  describe('device statuses', () => {
    it('keeps a device disconnected when an older ONLINE arrives late', () => {
      const s = new WardState()
      s.apply(status('DISCONNECTED', t0), t0)
      s.apply(status('ONLINE', t0 - second), t0)
      expect(s.tileState('p1', devices, t0, t0)).toBe('disconnected')
    })

    it('resolves a tie to DISCONNECTED, whichever arrives first', () => {
      const a = new WardState()
      a.apply(status('ONLINE', t0), t0)
      a.apply(status('DISCONNECTED', t0), t0)
      expect(a.tileState('p1', devices, t0, t0)).toBe('disconnected')
      const b = new WardState()
      b.apply(status('DISCONNECTED', t0), t0)
      b.apply(status('ONLINE', t0), t0)
      expect(b.tileState('p1', devices, t0, t0)).toBe('disconnected')
    })

    it('changes nothing for a duplicate status', () => {
      const s = new WardState()
      s.apply(status('DISCONNECTED', t0), t0)
      s.apply(status('ONLINE', t0 + 9 * second), t0 + 9 * second)
      s.apply(frame(t0 + 10 * second, { hr: 72 }), t0 + 10 * second)
      s.apply(status('ONLINE', t0 + 9 * second), t0 + 10 * second)
      expect(s.tileState('p1', devices, t0 + 10 * second, t0)).toBe('normal')
      s.apply(status('DISCONNECTED', t0), t0 + 10 * second)
      expect(s.tileState('p1', devices, t0 + 10 * second, t0)).toBe('normal')
    })

    it('ignores a repeated DISCONNECTED after a frame brought the device back', () => {
      const s = new WardState()
      s.apply(status('DISCONNECTED', t0), t0 + 6 * second)
      s.apply(frame(t0 + 20 * second, { hr: 72 }), t0 + 20 * second)
      s.apply(status('DISCONNECTED', t0), t0 + 21 * second)
      expect(s.tileState('p1', devices, t0 + 21 * second, t0)).toBe('normal')
      // A newer silence still counts.
      s.apply(status('ONLINE', t0 + 20 * second), t0 + 21 * second)
      s.apply(status('DISCONNECTED', t0 + 20 * second), t0 + 26 * second)
      expect(s.tileState('p1', devices, t0 + 26 * second, t0)).toBe('disconnected')
    })

    it('doesn’t take the device’s late last frame as it being back', () => {
      const s = new WardState()
      s.apply(status('DISCONNECTED', t0), t0 + 6 * second)
      s.apply(frame(t0, { hr: 72 }), t0 + 6 * second)
      expect(s.tileState('p1', devices, t0 + 6 * second, t0)).toBe('disconnected')
    })
  })

  describe('disconnect alerts', () => {
    it('shows on the tile as a warning, with the seconds silent counting on', () => {
      const s = new WardState()
      s.apply(status('DISCONNECTED', t0), t0 + 6 * second)
      s.apply(disconnectAlert('x1', 6.4), t0 + 6 * second)
      expect(s.tileState('p1', devices, t0 + 6 * second, t0)).toBe('warning')
      const a = s.disconnectAlert('p1', devices)!
      expect(a).toMatchObject({ id: 'x1', severity: 'warning', metric: 'device_connection' })
      expect(silentFor(a, t0 + 6 * second)).toBe(6)
      expect(silentFor(a, t0 + 7 * second)).toBe(7)
      expect(s.alerts('p1')).toHaveLength(0)
      expect(s.seen('p1')).toBe(true)
    })

    it('is replaced by a renotification', () => {
      const s = new WardState()
      s.apply(disconnectAlert('x1', 6), t0 + 6 * second)
      s.apply(disconnectAlert('x2', 306), t0 + 306 * second)
      expect(s.disconnectAlerts(() => devices).map((a) => a.id)).toEqual(['x2'])
      expect(silentFor(s.disconnectAlert('p1', devices)!, t0 + 306 * second)).toBe(306)
    })

    it('goes when its alertCleared arrives, but not another alert’s', () => {
      const s = new WardState()
      s.apply(disconnectAlert('x1', 6), t0 + 6 * second)
      s.apply(disconnectAlert('x2', 306), t0 + 306 * second)
      s.apply(cleared('x1'), t0 + 307 * second)
      expect(s.disconnectAlert('p1', devices)?.id).toBe('x2')
      s.apply(cleared('x2'), t0 + 308 * second)
      expect(s.disconnectAlert('p1', devices)).toBeNull()
    })

    it('isn’t hidden by a sibling device’s frames on a page opened mid-silence', () => {
      // d1 (SpO2) went silent at t0; the page opens at t0 + 2 min and never sees d1 send.
      const s = new WardState()
      const opened = t0 + 120 * second
      s.replaceAlerts(
        ['p1'],
        [
          openAlert('x1', {
            metric: 'METRIC_DEVICE_CONNECTION',
            severity: 'SEVERITY_WARNING',
            value: 6,
            threshold: 5,
            detectedAt: t0 + 6 * second,
          }),
        ],
        opened,
      )
      for (let i = 1; i <= 180; i++) {
        s.apply(frame(opened + i * second, { hr: 72 }, 'p1', 'd2'), opened + i * second)
      }
      // The renotify at t0 + 5 min.
      s.apply(disconnectAlert('x2', 306, t0 + 306 * second), t0 + 306 * second)
      s.apply(frame(t0 + 307 * second, { hr: 72 }, 'p1', 'd2'), t0 + 307 * second)
      expect(s.disconnectAlert('p1', devices)?.id).toBe('x2')
      expect(s.tileState('p1', ['d1', 'd2'], t0 + 307 * second, opened)).toBe('warning')
      s.apply(cleared('x2'), t0 + 400 * second)
      expect(s.disconnectAlert('p1', devices)).toBeNull()
    })

    describe('after its clear, with another of the patient’s devices silent', () => {
      const both = ['d1', 'd2']
      /** d2 went silent, then d1, whose alert replaced d2's; then d1 came back and it cleared. */
      function clearedWhileD2Silent(back: 'status' | 'frame') {
        const s = new WardState()
        s.apply(status('DISCONNECTED', t0, 'd2'), t0 + 6 * second)
        s.apply(disconnectAlert('x2', 6), t0 + 6 * second)
        s.apply(status('DISCONNECTED', t0 + 10 * second, 'd1'), t0 + 16 * second)
        s.apply(disconnectAlert('x1', 6), t0 + 16 * second)
        if (back === 'status') s.apply(status('ONLINE', t0 + 30 * second, 'd1'), t0 + 30 * second)
        else s.apply(frame(t0 + 30 * second, { hr: 72 }), t0 + 30 * second)
        s.apply(cleared('x1'), t0 + 31 * second)
        return s
      }

      it('stays, without the seconds silent (they’d be the device back’s)', () => {
        for (const back of ['status', 'frame'] as const) {
          const s = clearedWhileD2Silent(back)
          const a = s.disconnectAlert('p1', both)!
          expect(a.id).toBe('x1')
          expect(silentFor(a, t0 + 40 * second)).toBeNull()
          expect(s.tileState('p1', both, t0 + 40 * second, t0)).toBe('warning')
          expect(s.disconnectAlerts(() => both).map((d) => d.id)).toEqual(['x1'])
        }
      })

      it('goes once that device is back', () => {
        const s = clearedWhileD2Silent('status')
        s.apply(frame(t0 + 50 * second, { hr: 72 }, 'p1', 'd2'), t0 + 50 * second)
        expect(s.disconnectAlert('p1', both)).toBeNull()
        expect(s.disconnectAlerts(() => both)).toEqual([])
      })

      it('goes when that device is in a new silence, which raises its own alert', () => {
        const s = clearedWhileD2Silent('status')
        s.apply(status('ONLINE', t0 + 40 * second, 'd2'), t0 + 40 * second)
        s.apply(status('DISCONNECTED', t0 + 50 * second, 'd2'), t0 + 56 * second)
        expect(s.disconnectAlert('p1', both)).toBeNull()
        s.apply(disconnectAlert('x3', 6), t0 + 56 * second)
        expect(s.disconnectAlert('p1', both)).toMatchObject({ id: 'x3', silentSeconds: 6 })
      })

      it('stays, for a device whose return arrives after the clear, until it does', () => {
        const s = new WardState()
        s.apply(status('DISCONNECTED', t0), t0 + 6 * second)
        s.apply(disconnectAlert('x1', 6), t0 + 6 * second)
        s.apply(cleared('x1'), t0 + 30 * second)
        expect(s.disconnectAlert('p1', devices)?.id).toBe('x1')
        s.apply(status('ONLINE', t0 + 30 * second), t0 + 30 * second)
        expect(s.disconnectAlert('p1', devices)).toBeNull()
      })

      it('lets in another device’s alert detected a little earlier, by another worker’s clock', () => {
        const s = new WardState()
        s.apply(status('DISCONNECTED', t0), t0 + 6 * second)
        s.apply(disconnectAlert('x1', 6, t0 + 6 * second), t0 + 6 * second)
        s.apply(status('ONLINE', t0 + 30 * second), t0 + 30 * second)
        s.apply(cleared('x1'), t0 + 30 * second)
        s.apply(status('DISCONNECTED', t0 + 25 * second, 'd2'), t0 + 31 * second)
        s.apply(disconnectAlert('x3', 6, t0 + 5 * second), t0 + 31 * second)
        expect(s.disconnectAlert('p1', both)).toMatchObject({ id: 'x3', silentSeconds: 6 })
      })

      it('ends the same when an older alert of the silence lands after it, and its clear comes again', () => {
        const s = new WardState()
        s.apply(status('DISCONNECTED', t0, 'd2'), t0 + 6 * second)
        s.apply(status('DISCONNECTED', t0 + 10 * second, 'd1'), t0 + 16 * second)
        s.apply(disconnectAlert('x1', 306, t0 + 316 * second), t0 + 316 * second)
        s.apply(frame(t0 + 320 * second, { hr: 72 }), t0 + 320 * second)
        s.apply(cleared('x1'), t0 + 321 * second)
        // x0, the alert x1 renotified, lands late: shown again until the server clears it again.
        s.apply(disconnectAlert('x0', 6, t0 + 16 * second), t0 + 322 * second)
        expect(s.disconnectAlert('p1', both)).toMatchObject({ id: 'x0', silentSeconds: 6 })
        s.apply(cleared('x0'), t0 + 322 * second)
        expect(s.disconnectAlert('p1', both)).toMatchObject({ id: 'x0', silentSeconds: null })
        s.apply(status('ONLINE', t0 + 330 * second, 'd2'), t0 + 330 * second)
        expect(s.disconnectAlert('p1', both)).toBeNull()
      })

      it('counts only the patient’s own devices', () => {
        const s = clearedWhileD2Silent('status')
        expect(s.disconnectAlert('p1', ['d1'])).toBeNull()
      })
    })

    it('gives no seconds for a value that isn’t a finite number', () => {
      for (const value of ['NaN', 'Infinity', '-Infinity']) {
        const s = new WardState()
        s.apply(disconnectAlert('x1', value), t0)
        expect(silentFor(s.disconnectAlert('p1', devices)!, t0)).toBeNull()
      }
    })

    it('ends closed when it arrives after its own clear and the clear comes again', () => {
      const s = new WardState()
      s.apply(cleared('x1'), t0 + 7 * second)
      s.apply(disconnectAlert('x1', 6), t0 + 8 * second)
      s.apply(cleared('x1'), t0 + 8 * second)
      expect(s.disconnectAlert('p1', devices)).toBeNull()
    })

    it('doesn’t let an older alert landing late replace a newer one', () => {
      const s = new WardState()
      s.apply(disconnectAlert('x2', 6, t0 + 100 * second), t0 + 100 * second)
      s.apply(disconnectAlert('x1', 6, t0), t0 + 101 * second)
      s.apply(cleared('x1'), t0 + 101 * second)
      expect(s.disconnectAlert('p1', devices)?.id).toBe('x2')
    })
  })
})
