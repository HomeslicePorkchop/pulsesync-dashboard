import { create } from '@bufbuild/protobuf'
import { TimestampSchema, timestampFromMs } from '@bufbuild/protobuf/wkt'
import { TelemetryFrameSchema } from '@pulsesync/schemas/pulsesync/v1/telemetry_pb'
import { HistorySeries, type Window } from './series'

const from = Date.parse('2026-11-13T12:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString()
/** Every bucket, for tests not about the window. */
const all: Window = [-Infinity, Infinity]
const agg = (avg: number, min = avg, max = avg) => ({ avg, min, max })

function point(offsetS: number, hr: number | null, count = 1) {
  return {
    t: iso(from + offsetS * 1000),
    count,
    heart_rate: hr === null ? null : agg(hr),
    spo2: null,
    temperature: null,
  }
}

function series(points: ReturnType<typeof point>[], bucketSeconds = 5, toS = 60) {
  return new HistorySeries({
    from: iso(from),
    to: iso(from + toS * 1000),
    bucket_seconds: bucketSeconds,
    points,
  })
}

function frame(
  offsetMs: number,
  vitals: { heartRateBpm?: number; spo2Percent?: number },
  ingestedOffsetMs?: number,
) {
  return create(TelemetryFrameSchema, {
    patientId: 'p1',
    sentAt: timestampFromMs(from + offsetMs),
    ingestedAt:
      ingestedOffsetMs === undefined ? undefined : timestampFromMs(from + ingestedOffsetMs),
    ...vitals,
  })
}

describe('HistorySeries', () => {
  it('turns the API’s buckets into chart columns, in seconds', () => {
    const s = series([point(0, 70), point(5, 72)])
    expect(s.columns('heart_rate', all)).toEqual([
      [from / 1000, from / 1000 + 5],
      [70, 72],
      [70, 72],
      [70, 72],
    ])
    expect(s.columns('spo2', all)).toEqual([[], [], [], []])
  })

  it('breaks the line over a gap longer than 10 s', () => {
    const s = series([point(0, 70), point(5, 71), point(30, 72)])
    const [t, avg] = s.columns('heart_rate', all)
    expect(avg).toEqual([70, 71, null, 72])
    expect(t[2]).toBe(from / 1000 + 10)
  })

  it('breaks only after three missing buckets, for wide buckets', () => {
    const s = series([point(0, 70), point(180, 71), point(420, 72)], 60, 600)
    expect(s.columns('heart_rate', all)[1]).toEqual([70, 71, null, 72])
  })

  it('folds live frames into the bucket they were sent in, weighted by readings', () => {
    const s = series([point(60, 70, 3)], 5, 61)
    s.addFrame(frame(61_000, { heartRateBpm: 90 }))
    expect(s.columns('heart_rate', all)).toEqual([[from / 1000 + 60], [75], [70], [90]])
  })

  it('starts new buckets for later frames, on the API’s bucket boundaries', () => {
    const s = series([], 5, 60)
    s.addFrame(frame(62_500, { heartRateBpm: 80, spo2Percent: 97 }))
    s.addFrame(frame(64_999, { heartRateBpm: 82 }))
    s.addFrame(frame(65_000, { heartRateBpm: 84 }))
    expect(s.columns('heart_rate', all)).toEqual([
      [from / 1000 + 60, from / 1000 + 65],
      [81, 84],
      [80, 84],
      [82, 84],
    ])
    expect(s.columns('spo2', all)[1]).toEqual([97])
  })

  it('counts frames sent before the history’s end as counted, without a receipt time', () => {
    const s = series([point(55, 70)], 5, 60)
    s.addFrame(frame(59_999, { heartRateBpm: 200 }))
    expect(s.columns('heart_rate', all)[1]).toEqual([70])
  })

  it('skips frames the server had by the history’s end, by its clock', () => {
    const s = series([point(55, 70)], 5, 60)
    s.addFrame(frame(58_000, { heartRateBpm: 200 }, 59_000))
    expect(s.columns('heart_rate', all)[1]).toEqual([70])
  })

  it('skips frames from a fast device clock that the server had by the history’s end', () => {
    // Sent at 70 s by a clock running fast, received at 55 s: the reply has it.
    const s = series([point(70, 90)], 5, 60)
    s.addFrame(frame(71_000, { heartRateBpm: 200 }, 55_000))
    expect(s.columns('heart_rate', all)[1]).toEqual([90])
  })

  it('adds frames the server received from the history’s end on, whenever sent', () => {
    const s = series([point(70, 90)], 5, 60)
    s.addFrame(frame(71_000, { heartRateBpm: 100 }, 60_000))
    expect(s.columns('heart_rate', all)[1]).toEqual([95])
  })

  it('compares receipt times with the history’s end in whole microseconds, as the server does', () => {
    // The reply ends 300.5 µs into its last second (Go writes nanoseconds).
    const toS = from / 1000 + 60
    const s = new HistorySeries({
      from: iso(from),
      to: iso(from + 60_000).replace('.000Z', '.000300500Z'),
      bucket_seconds: 5,
      points: [point(70, 90)],
    })
    const received = (nanos: number, hr: number) =>
      create(TelemetryFrameSchema, {
        patientId: 'p1',
        sentAt: timestampFromMs(from + 71_000),
        ingestedAt: create(TimestampSchema, { seconds: BigInt(toS), nanos }),
        heartRateBpm: hr,
      })
    s.addFrame(received(299_999, 200)) // 299 µs: before the end, so in the reply
    s.addFrame(received(100_000, 200)) // the same millisecond, rounded or not
    expect(s.columns('heart_rate', all)[1]).toEqual([90])
    s.addFrame(received(300_999, 100)) // 300 µs: the end itself, so not in the reply
    expect(s.columns('heart_rate', all)[1]).toEqual([95])
  })

  it('reads the history’s end with or without a fraction or an offset', () => {
    const at = (to: string) =>
      new HistorySeries({ from: iso(from), to, bucket_seconds: 5, points: [] }).toMicros
    const end = (from + 60_000) * 1000
    expect(at('2026-11-13T12:01:00Z')).toBe(end)
    expect(at('2026-11-13T12:01:00.5Z')).toBe(end + 500_000)
    expect(at('2026-11-13T12:01:00.123456789Z')).toBe(end + 123_456)
    expect(at('2026-11-13T13:01:00.000001+01:00')).toBe(end + 1)
    // A form it doesn't read: at least the milliseconds.
    expect(at('2026-11-13T12:01:00.123456+0000')).toBe(end + 123_000)
  })

  it('adds frames from a lagging device clock that reached the server after the history', () => {
    // Sent at 30 s by the device's clock, 90 s behind: the server had it at 120 s.
    const s = series([point(30, 70)], 5, 60)
    s.addFrame(frame(30_000, { heartRateBpm: 90 }, 120_000))
    expect(s.columns('heart_rate', all)[1]).toEqual([80])
  })

  it('keeps frames sent ahead of the window’s end off the chart until their time', () => {
    const s = series([], 5, 60)
    s.addFrame(frame(300_000, { heartRateBpm: 80 })) // a device clock 4 minutes fast
    expect(s.columns('heart_rate', [from, from + 60_000])[1]).toEqual([])
    expect(s.columns('heart_rate', [from + 240_000, from + 300_000])[1]).toEqual([80])
  })

  it('rejects a reply it can’t place buckets in, naming the fields, not their values', () => {
    const odd = { from: 'x', to: iso(from), bucket_seconds: 0, points: [point(0, 71)] }
    expect(() => new HistorySeries(odd)).toThrow(
      /^Unusable history reply: bad from, bucket_seconds$/,
    )
    const reply = { from: iso(from), to: iso(from + 60_000), bucket_seconds: 5, points: [] }
    expect(() => new HistorySeries({ ...reply, bucket_seconds: 0 })).toThrow('Unusable')
    expect(() => new HistorySeries({ ...reply, from: 'yesterday' })).toThrow('Unusable')
    expect(() => new HistorySeries({ ...reply, to: '' })).toThrow('Unusable')
    expect(() => new HistorySeries({ ...reply, bucket_seconds: 0.5 })).toThrow('bad bucket_seconds')
    expect(() => new HistorySeries({ ...reply, bucket_seconds: Infinity })).toThrow(
      'bad bucket_seconds',
    )
    expect(() => new HistorySeries({ ...reply, points: null as never })).toThrow('bad points')
  })

  it('leaves out points with an unreadable time', () => {
    const s = series([point(0, 70), { ...point(5, 71), t: 'soon' }])
    expect(s.columns('heart_rate', all)[1]).toEqual([70])
  })

  it('ignores frames without a send time or readings', () => {
    const s = series([], 5, 0)
    s.addFrame(create(TelemetryFrameSchema, { heartRateBpm: 80 }))
    s.addFrame(frame(1_000, {}))
    expect(s.columns('heart_rate', all)).toEqual([[], [], [], []])
  })

  it('drops buckets that ended before the window', () => {
    const s = series([point(0, 70), point(5, 71), point(10, 72)])
    s.dropBefore(from + 10_000)
    expect(s.columns('heart_rate', all)[1]).toEqual([72])
  })

  it('gives only the buckets that overlap the window', () => {
    const s = series([point(0, 70), point(5, 71), point(10, 72), point(15, 73)])
    // From 7 s (inside the second bucket) to 10 s (the third's start).
    expect(s.columns('heart_rate', [from + 7_000, from + 10_000])[1]).toEqual([71, 72])
  })
})

describe('HistorySeries.summary', () => {
  it('averages over readings, so a part-filled bucket counts for less, with the overall range', () => {
    const s = series([
      { ...point(0, 70, 3), heart_rate: agg(70, 60, 75) },
      { ...point(5, 90, 1), heart_rate: agg(90, 85, 110) },
    ])
    expect(s.summary('heart_rate', all)).toEqual({ avg: 75, min: 60, max: 110 })
  })

  it('covers only the window, as the chart does', () => {
    const s = series([point(0, 70), point(5, 90)])
    expect(s.summary('heart_rate', [from + 5_000, from + 9_000])).toEqual({
      avg: 90,
      min: 90,
      max: 90,
    })
  })

  it('is null with no readings', () => {
    expect(series([]).summary('heart_rate', all)).toBeNull()
  })
})
