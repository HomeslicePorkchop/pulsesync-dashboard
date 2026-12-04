import type { Schemas } from '../api/client'

export type Threshold = Schemas['Threshold']

/**
 * Whose rules a section shows: a patient's (with the ward they're on, whose
 * defaults their overrides replace), or a ward's defaults.
 */
export type ThresholdScope =
  { kind: 'patient'; id: string; ward: string | null } | { kind: 'ward'; ward: string }
export type ThresholdChange = Schemas['ThresholdChange']
export type Metric = Schemas['Metric']
export type Severity = Schemas['Severity']

/**
 * Each metric's name, unit and the bounds a threshold may be set within: the
 * API's own limits (pulsesync-backend internal/api/thresholds.go), checked
 * here first so a typo gets a clear message before anything is sent.
 */
export const metrics: Record<
  Metric,
  { title: string; noun: string; unit: string; lo: number; hi: number }
> = {
  heart_rate: { title: 'Heart rate', noun: 'heart rate', unit: 'bpm', lo: 0, hi: 300 },
  spo2: { title: 'SpO₂', noun: 'SpO₂', unit: '%', lo: 0, hi: 100 },
  temperature: { title: 'Temperature', noun: 'temperature', unit: '°C', lo: 25, hi: 45 },
}

export const metricOrder: Metric[] = ['heart_rate', 'spo2', 'temperature']
export const severityOrder: Severity[] = ['critical', 'warning']

const isBound = (v: unknown) => v === null || (typeof v === 'number' && Number.isFinite(v))

/**
 * Whether a reply's rule is one this page can show and change: a known metric
 * and severity, usable bounds, and the updated_at a change is conditional on.
 */
export function isRule(t: unknown): t is Threshold {
  if (typeof t !== 'object' || t === null) return false
  const r = t as Record<string, unknown>
  return (
    typeof r.metric === 'string' &&
    Object.hasOwn(metrics, r.metric) &&
    severityOrder.includes(r.severity as Severity) &&
    isBound(r.min_value) &&
    isBound(r.max_value) &&
    typeof r.window_seconds === 'number' &&
    typeof r.updated_at === 'string'
  )
}

/** Whether a reply's change record is one this page can show. */
export function isChange(c: unknown): c is ThresholdChange {
  if (typeof c !== 'object' || c === null) return false
  const r = c as Record<string, unknown>
  return (
    typeof r.metric === 'string' &&
    Object.hasOwn(metrics, r.metric) &&
    severityOrder.includes(r.severity as Severity) &&
    (r.action === 'set' || r.action === 'reset') &&
    [r.old_min, r.old_max, r.new_min, r.new_max].every(isBound) &&
    typeof r.window_seconds === 'number' &&
    typeof r.changed_by === 'string' &&
    typeof r.changed_at === 'string'
  )
}

/** A rule's identity: an override replaces the default with the same three. */
export function ruleId(t: Pick<Threshold, 'metric' | 'severity' | 'window_seconds'>): string {
  return `${t.metric}:${t.severity}:${t.window_seconds}`
}

/** Rules in display order: by metric, then critical before warning, then window. */
export function sortRules(rules: Threshold[]): Threshold[] {
  return [...rules].sort(
    (a, b) =>
      metricOrder.indexOf(a.metric) - metricOrder.indexOf(b.metric) ||
      severityOrder.indexOf(a.severity) - severityOrder.indexOf(b.severity) ||
      a.window_seconds - b.window_seconds,
  )
}

/** A bound as entered, not rounded: 92.5 % must not read as 93 %. */
export function formatValue(v: number): string {
  return String(v)
}

/** "below 40 or above 150 bpm", or "no bounds". */
export function describeBounds(metric: Metric, min: number | null, max: number | null): string {
  const parts = [
    min !== null && `below ${formatValue(min)}`,
    max !== null && `above ${formatValue(max)}`,
  ].filter(Boolean)
  if (parts.length === 0) return 'no bounds'
  return `${parts.join(' or ')} ${metrics[metric].unit}`
}

/** "instant", or "60 s average". */
export function describeWindow(windowSeconds: number): string {
  return windowSeconds > 0 ? `${windowSeconds} s average` : 'instant'
}

/** "Heart rate critical", for messages. */
export function ruleName(t: Pick<Threshold, 'metric' | 'severity'>): string {
  return `${metrics[t.metric].title} ${t.severity}`
}

// A comma as the decimal point too, as decimal keypads show in some locales.
const numberPattern = /^-?\d+([.,]\d+)?$/

/**
 * Reads the bounds typed into the editor, by the API's rules: blank for no
 * bound, but at least one; each within the metric's limits; the lower below
 * the upper. Returns a message saying what's wrong otherwise.
 */
export function parseBounds(
  metric: Metric,
  minText: string,
  maxText: string,
): { ok: true; min: number | null; max: number | null } | { ok: false; message: string } {
  const { unit, lo, hi } = metrics[metric]
  const read = (text: string, name: string): { value: number | null } | { message: string } => {
    const t = text.trim()
    if (t === '') return { value: null }
    if (!numberPattern.test(t)) return { message: `${name} must be a number, like 40 or 37.5.` }
    const v = Number(t.replace(',', '.'))
    if (v < lo || v > hi) return { message: `${name} must be from ${lo} to ${hi} ${unit}.` }
    return { value: v }
  }
  const min = read(minText, 'Alert below')
  if ('message' in min) return { ok: false, message: min.message }
  const max = read(maxText, 'Alert above')
  if ('message' in max) return { ok: false, message: max.message }
  if (min.value === null && max.value === null) {
    return { ok: false, message: 'Set at least one bound: a rule with neither never alerts.' }
  }
  if (min.value !== null && max.value !== null && min.value >= max.value) {
    return { ok: false, message: 'Alert below must be less than alert above.' }
  }
  return { ok: true, min: min.value, max: max.value }
}
