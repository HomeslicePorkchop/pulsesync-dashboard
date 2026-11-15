import { timestampMs } from '@bufbuild/protobuf/wkt'
import type { TelemetryFrame } from '@pulsesync/schemas/pulsesync/v1/telemetry_pb'
import type { Schemas } from '../api/client'
import type { VitalKey } from '../live/wardState'

type HistoryPoint = Schemas['HistoryPoint']

export const vitalKeys: VitalKey[] = ['heart_rate', 'spo2', 'temperature']

/**
 * A line breaks where buckets are missing for longer than this (and at least
 * three buckets): as long as the overview takes to call a patient
 * disconnected (STALE_AFTER_MS), so a gap on the chart means one there too.
 */
const gapMs = 10_000

interface Aggregate {
  avg: number
  min: number
  max: number
  /** How many readings the average is over, to fold more in. */
  n: number
}

interface Bucket {
  /** Start, in ms since the epoch. */
  t: number
  vitals: Partial<Record<VitalKey, Aggregate>>
}

/** uPlot columns for one vital: bucket starts (seconds), then average, minimum and maximum. */
export type Columns = [number[], (number | null)[], (number | null)[], (number | null)[]]

/** A time window, in ms since the epoch: [start, end]. */
export type Window = [number, number]

/**
 * A patient's vitals over a time range, in the API's buckets
 * (GET /v1/patients/{id}/telemetry), with live frames folded in as they
 * arrive. Buckets are by the device's clock (`sent_at`), as the API's are.
 */
export class HistorySeries {
  readonly from: number
  /**
   * The end of what the API returned, by the server's clock: it counted
   * frames sent before it that it had received by then.
   */
  readonly to: number
  readonly bucketMs: number
  private readonly buckets = new Map<number, Bucket>()

  constructor(response: {
    from: string
    to: string
    bucket_seconds: number
    points: HistoryPoint[]
  }) {
    this.from = Date.parse(response.from)
    this.to = Date.parse(response.to)
    this.bucketMs = response.bucket_seconds * 1000
    // The API's buckets are whole seconds, at least one. The message names
    // the fields, not their values, which could be patient data.
    const bad = [
      !Number.isFinite(this.from) && 'from',
      !Number.isFinite(this.to) && 'to',
      !(Number.isFinite(this.bucketMs) && this.bucketMs >= 1000) && 'bucket_seconds',
      !Array.isArray(response.points) && 'points',
    ].filter(Boolean)
    if (bad.length > 0) throw new Error(`Unusable history reply: bad ${bad.join(', ')}`)
    for (const p of response.points) {
      const t = Date.parse(p.t)
      if (!Number.isFinite(t)) continue
      const bucket: Bucket = { t, vitals: {} }
      for (const key of vitalKeys) {
        const a = p[key]
        // The API counts frames per bucket, not readings per vital; frames
        // usually carry every vital, so weight by that.
        if (a) bucket.vitals[key] = { ...a, n: Math.max(p.count, 1) }
      }
      this.buckets.set(this.index(t), bucket)
    }
  }

  /**
   * Folds a live frame into its bucket, unless the API's reply probably
   * counted it: sent before `to` and received by the server by then, both by
   * the server's clock, so a device clock that lags still has its late frames
   * added. Probably, since the server counts frames it has stored, a moment
   * after receiving them: one received just before `to` but not yet stored is
   * in neither, and one sent before `to`, received after it but stored before
   * the query ran is in both. Without a receipt time, frames sent before `to`
   * count as counted.
   *
   * Frames sent ahead of the chart's end (a device clock that runs fast; the
   * server takes up to 5 minutes) wait in their buckets until their time.
   */
  addFrame(frame: TelemetryFrame) {
    if (!frame.sentAt) return
    const sent = timestampMs(frame.sentAt)
    const ingested = frame.ingestedAt ? timestampMs(frame.ingestedAt) : -Infinity
    if (sent < this.to && ingested < this.to) return
    const readings: Partial<Record<VitalKey, number | undefined>> = {
      heart_rate: frame.heartRateBpm,
      spo2: frame.spo2Percent,
      temperature: frame.temperatureCelsius,
    }
    const i = this.index(sent)
    let bucket = this.buckets.get(i)
    for (const key of vitalKeys) {
      const v = readings[key]
      if (v === undefined || !Number.isFinite(v)) continue
      bucket ??= { t: this.from + i * this.bucketMs, vitals: {} }
      const a = bucket.vitals[key]
      bucket.vitals[key] = a
        ? {
            avg: (a.avg * a.n + v) / (a.n + 1),
            min: Math.min(a.min, v),
            max: Math.max(a.max, v),
            n: a.n + 1,
          }
        : { avg: v, min: v, max: v, n: 1 }
    }
    if (bucket) this.buckets.set(i, bucket)
  }

  /** Drops buckets that ended before `start`, as the window moves on. */
  dropBefore(start: number) {
    for (const [i, b] of this.buckets) {
      if (b.t + this.bucketMs <= start) this.buckets.delete(i)
    }
  }

  /**
   * One vital's buckets in the window, oldest first, with nulls where the
   * line should break.
   */
  columns(key: VitalKey, window: Window): Columns {
    const out: Columns = [[], [], [], []]
    const breakAfter = Math.max(gapMs, 3 * this.bucketMs)
    let last: number | null = null
    for (const [b, a] of this.inWindow(key, window)) {
      if (last !== null && b.t - last > breakAfter) push(out, (last + this.bucketMs) / 1000, null)
      push(out, b.t / 1000, a)
      last = b.t
    }
    return out
  }

  /**
   * Summary figures for a vital's text alternative, over what the chart
   * shows, or null with no readings. The average is over readings, not
   * buckets, so a part-filled bucket counts for less.
   */
  summary(key: VitalKey, window: Window): { avg: number; min: number; max: number } | null {
    let sum = 0
    let n = 0
    let min = Infinity
    let max = -Infinity
    for (const [, a] of this.inWindow(key, window)) {
      sum += a.avg * a.n
      n += a.n
      min = Math.min(min, a.min)
      max = Math.max(max, a.max)
    }
    return n === 0 ? null : { avg: sum / n, min, max }
  }

  /** A vital's buckets that overlap the window, oldest first. */
  private inWindow(key: VitalKey, [start, end]: Window): [Bucket, Aggregate][] {
    const out: [Bucket, Aggregate][] = []
    for (const i of [...this.buckets.keys()].sort((a, b) => a - b)) {
      const b = this.buckets.get(i)!
      const a = b.vitals[key]
      if (a && b.t + this.bucketMs > start && b.t <= end) out.push([b, a])
    }
    return out
  }

  private index(t: number) {
    return Math.floor((t - this.from) / this.bucketMs)
  }
}

function push(out: Columns, t: number, a: Aggregate | null) {
  out[0].push(t)
  out[1].push(a?.avg ?? null)
  out[2].push(a?.min ?? null)
  out[3].push(a?.max ?? null)
}
