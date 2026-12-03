import { fromJsonString } from '@bufbuild/protobuf'
import { LiveEventSchema } from '@pulsesync/schemas/pulsesync/v1/live_pb'
import type { LiveData } from './LiveFeed'
import { ALERT_CLEAR_AFTER_MS, STALE_AFTER_MS, WardState, silentFor } from './wardState'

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

function alert(
  id: string,
  opts: { metric?: string; severity?: string; value: number; threshold: number; window?: string },
) {
  return event({
    alert: {
      alertId: id,
      patientId: 'p1',
      metric: opts.metric ?? 'METRIC_SPO2',
      severity: opts.severity ?? 'SEVERITY_CRITICAL',
      value: opts.value,
      threshold: opts.threshold,
      window: opts.window,
    },
  })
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

/** A heartbeat detector alert: the device silent `value` s since its last frame at `lastFrameAt`. */
function disconnectAlert(id: string, value: number | string, lastFrameAt = t0) {
  return event({
    alert: {
      alertId: id,
      patientId: 'p1',
      metric: 'METRIC_DEVICE_CONNECTION',
      severity: 'SEVERITY_WARNING',
      value,
      threshold: 5,
      hops: {
        sentAt: new Date(lastFrameAt).toISOString(),
        ingestedAt: new Date(lastFrameAt).toISOString(),
      },
    },
  })
}

function cleared(id: string) {
  return event({
    alertCleared: {
      alertId: id,
      patientId: 'p1',
      metric: 'METRIC_DEVICE_CONNECTION',
      severity: 'SEVERITY_WARNING',
    },
  })
}

function hrCritical(min: number, max: number) {
  return {
    metric: 'heart_rate' as const,
    severity: 'critical' as const,
    min_value: min,
    max_value: max,
    window_seconds: 0,
    updated_at: '2026-11-10T00:00:00Z',
  }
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

  it('clears an instant alert 60 s after its vital was last out of range', () => {
    const s = new WardState()
    s.apply(alert('a', { value: 85, threshold: 90 }), t0) // below 90
    s.apply(frame(t0 + 10 * second, { spo2: 86 }), t0 + 10 * second) // still below: keeps it open
    s.apply(frame(t0 + 20 * second, { spo2: 95 }), t0 + 20 * second) // back in range
    s.apply(frame(t0 + 30 * second, { hr: 80 }), t0 + 30 * second) // no SpO2: neither
    s.expire(t0 + 10 * second + ALERT_CLEAR_AFTER_MS - 1)
    expect(s.alerts('p1')).toHaveLength(1)
    s.expire(t0 + 10 * second + ALERT_CLEAR_AFTER_MS)
    expect(s.alerts('p1')).toHaveLength(0)
    expect(s.tileState('p1', devices, t0 + 71 * second, t0 + 70 * second)).toBe('normal')
  })

  it('treats a value equal to the threshold as in range, as the workers do', () => {
    const s = new WardState()
    s.apply(alert('a', { metric: 'METRIC_HEART_RATE', value: 140, threshold: 130 }), t0) // above 130
    s.apply(frame(t0 + 30 * second, { hr: 130 }), t0 + 30 * second)
    s.expire(t0 + ALERT_CLEAR_AFTER_MS)
    expect(s.alerts('p1')).toHaveLength(0)
  })

  it('judges a windowed alert by the average over its window', () => {
    const s = new WardState()
    // Readings for the whole 30 s window, averaging above 120.
    for (let i = 0; i <= 30; i++) s.apply(frame(t0 + i * second, { hr: 130 }), t0 + i * second)
    s.apply(
      alert('a', { metric: 'METRIC_HEART_RATE', value: 130, threshold: 120, window: '30s' }),
      t0 + 30 * second,
    )
    // One normal reading doesn't bring the 30 s average back under 120…
    const t1 = t0 + 31 * second
    s.apply(frame(t1, { hr: 90 }), t1)
    s.expire(t0 + 30 * second + ALERT_CLEAR_AFTER_MS)
    expect(s.alerts('p1')).toHaveLength(1)
    // …but 30 s of them does, and the alert clears 60 s after the last breaching average.
    let lastBreach = t1
    for (let i = 32; i <= 70; i++) {
      const at = t0 + i * second
      s.apply(frame(at, { hr: 90 }), at)
      if (s.alerts('p1')[0].lastBreachAt === at) lastBreach = at
    }
    expect(lastBreach).toBeLessThan(t0 + 50 * second)
    s.expire(lastBreach + ALERT_CLEAR_AFTER_MS)
    expect(s.alerts('p1')).toHaveLength(0)
  })

  it('doesn’t judge a window it has too few readings for', () => {
    const s = new WardState()
    s.apply(
      alert('a', { metric: 'METRIC_HEART_RATE', value: 130, threshold: 120, window: '30s' }),
      t0,
    )
    // Only 10 s of readings (under 80% of the window), all high: no verdict, so no breach.
    for (let i = 1; i <= 10; i++) s.apply(frame(t0 + i * second, { hr: 130 }), t0 + i * second)
    expect(s.alerts('p1')[0].lastBreachAt).toBe(t0)
  })

  it('replaces an alert when the condition renotifies', () => {
    const s = new WardState()
    s.apply(alert('first', { value: 85, threshold: 90 }), t0)
    s.apply(alert('second', { value: 84, threshold: 90 }), t0 + 5 * 60 * second)
    expect(s.allAlerts().map((a) => a.id)).toEqual(['second'])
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

  it('keeps alerts through a feed outage and restarts their clear clock on reconnect', () => {
    const s = new WardState()
    s.resume(t0)
    s.apply(alert('a', { value: 82, threshold: 90 }), t0)
    // The feed is down from t0 + 5 s for 3 minutes: the hook doesn't call expire then.
    const back = t0 + 185 * second
    s.resume(back)
    s.expire(back + ALERT_CLEAR_AFTER_MS - 1)
    expect(s.alerts('p1')).toHaveLength(1)
    s.expire(back + ALERT_CLEAR_AFTER_MS)
    expect(s.alerts('p1')).toHaveLength(0)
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

  it('judges both bounds of a two-sided rule once its thresholds are loaded', () => {
    const s = new WardState()
    s.apply(
      alert('a', { metric: 'METRIC_HEART_RATE', value: 160, threshold: 150 }), // above 150
      t0,
    )
    s.setRules('p1', [hrCritical(40, 150)], t0)
    // Now bradycardic: below the same rule's other bound, so still breaching.
    for (let i = 1; i <= 61; i++) s.apply(frame(t0 + i * second, { hr: 35 }), t0 + i * second)
    s.expire(t0 + 61 * second)
    expect(s.alerts('p1')).toHaveLength(1)
  })

  it('applies thresholds only to alerts that arrived before they were requested', () => {
    const s = new WardState()
    s.apply(alert('a', { metric: 'METRIC_HEART_RATE', value: 30, threshold: 40 }), t0)
    expect(s.needsRules('p1')).toBe(true)
    s.setRules('p1', [hrCritical(40, 150)], t0 - 1) // requested before the alert
    expect(s.alerts('p1')[0].bounds).toBeNull()
    s.setRules('p1', [hrCritical(40, 150)], t0)
    expect(s.alerts('p1')[0].bounds).toEqual({ min: 40, max: 150 })
    expect(s.needsRules('p1')).toBe(false)
    // A later alert needs them again: the rule may have been edited meanwhile.
    s.apply(
      alert('b', {
        metric: 'METRIC_HEART_RATE',
        value: 30,
        threshold: 40,
        severity: 'SEVERITY_WARNING',
      }),
      t0 + second,
    )
    expect(s.needsRules('p1')).toBe(true)
    expect(s.needsRules('p2')).toBe(false)
  })

  it('trusts a rule’s other bound only from thresholds fetched after the alert', () => {
    const s = new WardState()
    // Cached from earlier: 40-150. A clinician has since raised the minimum to 50.
    s.apply(
      alert('old', { metric: 'METRIC_HEART_RATE', value: 30, threshold: 40 }),
      t0 - 60 * second,
    )
    s.setRules('p1', [hrCritical(40, 150)], t0 - 60 * second)
    // An alert above 150 (which the old rules would match), then fresh rules.
    s.apply(alert('a', { metric: 'METRIC_HEART_RATE', value: 160, threshold: 150 }), t0)
    expect(s.alerts('p1').find((x) => x.id === 'a')!.bounds).toBeNull()
    s.setRules('p1', [hrCritical(50, 150)], t0 + 100)
    // HR 45: under the new minimum, so the workers keep the condition open; so does the client.
    for (let i = 1; i <= 61; i++) s.apply(frame(t0 + i * second, { hr: 45 }), t0 + i * second)
    s.expire(t0 + 61 * second)
    expect(s.alerts('p1').map((x) => x.id)).toContain('a')
  })

  it('doesn’t trust thresholds that disagree with an alert, and asks for them again', () => {
    const s = new WardState()
    // The alert crossed 120, but the fetched rule says 150 (it changed again in between).
    s.apply(alert('a', { metric: 'METRIC_HEART_RATE', value: 130, threshold: 120 }), t0)
    s.setRules('p1', [hrCritical(40, 150)], t0 + 100)
    expect(s.alerts('p1')[0].bounds).toBeNull()
    expect(s.needsRules('p1')).toBe(true)
    // Judged on the alert's own side meanwhile: 130 is still above 120.
    for (let i = 1; i <= 61; i++) s.apply(frame(t0 + i * second, { hr: 130 }), t0 + i * second)
    s.expire(t0 + 61 * second)
    expect(s.alerts('p1')).toHaveLength(1)
  })

  it('keeps a windowed alert while it has too little data of its own to judge', () => {
    const s = new WardState()
    s.resume(t0) // just (re)connected: no history yet
    s.apply(
      alert('a', { metric: 'METRIC_HEART_RATE', value: 130, threshold: 120, window: '300s' }),
      t0,
    )
    // In-range readings, but under 80% of a 5-minute window since connecting:
    // the workers, with the full window, may still see a breach.
    for (let i = 1; i <= 90; i++) s.apply(frame(t0 + i * second, { hr: 90 }), t0 + i * second)
    s.expire(t0 + 90 * second)
    expect(s.alerts('p1')).toHaveLength(1)
  })

  it('treats a frame after a disconnected status as the device being back', () => {
    const s = new WardState()
    s.apply(event({ deviceStatus: { deviceId: 'd1', state: 'DEVICE_STATE_DISCONNECTED' } }), t0)
    expect(s.tileState('p1', devices, t0, t0)).toBe('disconnected')
    s.apply(frame(t0 + second, { hr: 72 }), t0 + second)
    expect(s.tileState('p1', devices, t0 + second, t0)).toBe('normal')
  })

  it('bounds the frames it keeps', () => {
    const s = new WardState()
    s.apply(
      alert('a', { metric: 'METRIC_HEART_RATE', value: 130, threshold: 120, window: '30s' }),
      t0,
    )
    // 20 frames a second for 5 minutes, all high, then the average is still judged.
    for (let i = 0; i < 6000; i++) {
      const at = t0 + i * 50
      s.apply(frame(at, { hr: 130 }), at)
    }
    expect(s.alerts('p1')[0].lastBreachAt).toBe(t0 + 5999 * 50)
  })

  it('keeps at most 20 readings a second per vital over its window, as the workers do', () => {
    const s = new WardState()
    // 100 frames a second for 2 minutes; with no alert the window kept is 60 s.
    for (let i = 0; i < 12_000; i++) {
      const at = t0 + i * 10
      s.apply(frame(at, { hr: 72 }), at)
    }
    expect(s.bufferedFrames('p1')).toBe(20 * 3 * 60)
  })

  it('knows which patients the feed has sent anything for', () => {
    const s = new WardState()
    expect(s.seen('p1')).toBe(false)
    s.apply(frame(t0, { hr: 72 }), t0)
    expect(s.seen('p1')).toBe(true)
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

    it('isn’t cleared by the vital-sign rules', () => {
      const s = new WardState()
      s.apply(status('DISCONNECTED', t0), t0 + 6 * second)
      s.apply(disconnectAlert('x1', 6), t0 + 6 * second)
      s.resume(t0 + 7 * second)
      s.expire(t0 + 10 * 60 * second)
      expect(s.disconnectAlert('p1', devices)?.id).toBe('x1')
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

    it('goes once the device is back, though its alertCleared was missed', () => {
      const s = new WardState()
      s.apply(frame(t0, { hr: 72 }), t0)
      s.apply(status('DISCONNECTED', t0), t0 + 6 * second)
      s.apply(disconnectAlert('x1', 6), t0 + 6 * second)
      s.apply(frame(t0 + 20 * second, { hr: 72 }), t0 + 20 * second)
      expect(s.disconnectAlert('p1', devices)).toBeNull()
      expect(s.tileState('p1', devices, t0 + 20 * second, t0)).toBe('normal')
    })

    it('stays while a device that has sent hasn’t sent since the silence began', () => {
      const s = new WardState()
      s.apply(frame(t0, { hr: 72 }, 'p1', 'd1'), t0)
      s.apply(frame(t0, { spo2: 97 }, 'p1', 'd2'), t0)
      // A renotify carries no status, and the DISCONNECTED one was missed.
      s.apply(disconnectAlert('x2', 306), t0 + 306 * second)
      s.apply(frame(t0 + 307 * second, { spo2: 97 }, 'p1', 'd2'), t0 + 307 * second)
      expect(s.disconnectAlert('p1', ['d1', 'd2'])?.id).toBe('x2')
      // A spare device that never sends doesn't hold it up.
      s.apply(frame(t0 + 308 * second, { hr: 72 }, 'p1', 'd1'), t0 + 308 * second)
      expect(s.disconnectAlert('p1', ['d1', 'd2', 'spare'])).toBeNull()
    })

    it('stays while any of the patient’s devices is disconnected', () => {
      const s = new WardState()
      s.apply(status('DISCONNECTED', t0, 'd2'), t0 + 6 * second)
      s.apply(disconnectAlert('x1', 6), t0 + 6 * second)
      s.apply(frame(t0 + 7 * second, { hr: 72 }, 'p1', 'd1'), t0 + 7 * second)
      expect(s.disconnectAlert('p1', ['d1', 'd2'])?.id).toBe('x1')
    })

    it('gives no seconds for a value that isn’t a finite number', () => {
      for (const value of ['NaN', 'Infinity', '-Infinity']) {
        const s = new WardState()
        s.apply(disconnectAlert('x1', value), t0)
        expect(silentFor(s.disconnectAlert('p1', devices)!, t0)).toBeNull()
      }
    })

    it('doesn’t come back once the device is back, when it goes silent again', () => {
      const s = new WardState()
      s.apply(disconnectAlert('x1', 1200), t0 + 1200 * second)
      s.apply(frame(t0 + 1201 * second, { hr: 72 }), t0 + 1201 * second)
      expect(s.disconnectAlert('p1', devices)).toBeNull()
      // The next silence: its status can arrive before its alert.
      s.apply(status('DISCONNECTED', t0 + 1201 * second), t0 + 1207 * second)
      expect(s.disconnectAlert('p1', devices)).toBeNull()
      expect(s.tileState('p1', devices, t0 + 1207 * second, t0)).toBe('disconnected')
    })

    it('doesn’t come back for a new silence that arrives before anything looked', () => {
      const s = new WardState()
      s.apply(disconnectAlert('x1', 1200), t0 + 1200 * second)
      // Back, then silent again, between two renders (a throttled background tab).
      s.apply(frame(t0 + 1201 * second, { hr: 72 }), t0 + 1201 * second)
      s.apply(status('DISCONNECTED', t0 + 1201 * second), t0 + 1207 * second)
      expect(s.disconnectAlert('p1', devices)).toBeNull()
      expect(s.tileState('p1', devices, t0 + 1207 * second, t0)).toBe('disconnected')
    })

    it('hides an alert that arrives after its own alertCleared, once the device is back', () => {
      const s = new WardState()
      s.apply(frame(t0, { hr: 72 }), t0)
      s.apply(status('DISCONNECTED', t0), t0 + 6 * second)
      s.apply(status('ONLINE', t0 + 7 * second), t0 + 7 * second)
      s.apply(cleared('x1'), t0 + 7 * second)
      s.apply(frame(t0 + 7 * second, { hr: 72 }), t0 + 7 * second)
      s.apply(disconnectAlert('x1', 6), t0 + 8 * second)
      expect(s.disconnectAlert('p1', devices)).toBeNull()
      // The server sends the clear again after the alert, which changes nothing.
      s.apply(cleared('x1'), t0 + 8 * second)
      expect(s.tileState('p1', devices, t0 + 8 * second, t0)).toBe('normal')
    })

    it('ends an alert that doesn’t say when the silence began only with its alertCleared', () => {
      const s = new WardState()
      s.apply(
        event({
          alert: {
            alertId: 'x1',
            patientId: 'p1',
            metric: 'METRIC_DEVICE_CONNECTION',
            severity: 'SEVERITY_WARNING',
            value: 6,
            threshold: 5,
          },
        }),
        t0,
      )
      s.apply(frame(t0 + second, { hr: 72 }), t0 + second)
      expect(s.disconnectAlert('p1', devices)?.id).toBe('x1')
      s.apply(cleared('x1'), t0 + 2 * second)
      expect(s.disconnectAlert('p1', devices)).toBeNull()
    })
  })
})
