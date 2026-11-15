import { useEffect, useRef, useSyncExternalStore } from 'react'
import uPlot from 'uplot'
import 'uplot/dist/uPlot.min.css'
import type { Schemas } from '../api/client'
import type { Columns } from './series'

type Threshold = Schemas['Threshold']

export interface AlertMarker {
  id: string
  /** When the triggering frame was sent, in ms (the charts' clock). */
  at: number
  severity: 'warning' | 'critical'
}

interface ChartProps {
  columns: Columns
  /** The x axis, in ms. */
  range: [number, number]
  thresholds: Threshold[]
  alerts: AlertMarker[]
  /** For the y axis, e.g. "bpm". */
  unit: string
}

const height = 180

const darkQuery = '(prefers-color-scheme: dark)'

// Module-level, so useSyncExternalStore doesn't resubscribe on every render.
function subscribeToMode(onChange: () => void) {
  const query = matchMedia(darkQuery)
  query.addEventListener('change', onChange)
  return () => query.removeEventListener('change', onChange)
}

function isDarkMode() {
  return matchMedia(darkQuery).matches
}

/** Whether the page is in dark mode, which sets its colours (index.css). */
function useDarkMode(): boolean {
  return useSyncExternalStore(subscribeToMode, isDarkMode)
}

/** The page's colours, so the chart follows light and dark mode. */
function colours() {
  const style = getComputedStyle(document.documentElement)
  const get = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback
  return {
    line: get('--accent', '#0f766e'),
    band: get('--chart-band', 'rgba(15, 118, 110, 0.2)'),
    text: get('--muted', '#5b6470'),
    grid: get('--border', '#d9dde3'),
    warning: get('--warning', '#b54708'),
    critical: get('--critical', '#b42318'),
  }
}

/**
 * One vital's chart: the average as a line, the min–max range as a band,
 * the current thresholds as dashed lines and alerts as vertical markers.
 * Drawn on a canvas, so it's hidden from screen readers: the caption beside
 * it says the same in words.
 */
export function VitalChart(props: ChartProps) {
  const container = useRef<HTMLDivElement>(null)
  const chart = useRef<uPlot | null>(null)
  // The draw hook reads the latest props from here.
  const latest = useRef(props)
  // Made again in the other mode's colours when it changes.
  const dark = useDarkMode()

  useEffect(() => {
    const target = container.current!
    const c = colours()
    const opts: uPlot.Options = {
      width: target.clientWidth || 600,
      height,
      legend: { show: false },
      cursor: { show: false },
      scales: {
        x: {
          time: true,
          range: () => [latest.current.range[0] / 1000, latest.current.range[1] / 1000],
        },
        y: { range: (_u, min, max) => yRange(min, max, latest.current.thresholds) },
      },
      axes: [
        { stroke: c.text, grid: { stroke: c.grid } },
        { stroke: c.text, grid: { stroke: c.grid }, label: latest.current.unit, size: 50 },
      ],
      series: [
        {},
        { stroke: c.line, width: 2, points: { show: false } },
        { stroke: 'transparent', points: { show: false } },
        { stroke: 'transparent', points: { show: false } },
      ],
      bands: [{ series: [3, 2], fill: c.band }],
      hooks: { draw: [(u) => drawOverlays(u, latest.current, c)] },
    }
    const u = new uPlot(opts, latest.current.columns, target)
    chart.current = u
    const resize =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => u.setSize({ width: target.clientWidth, height }))
    resize?.observe(target)
    return () => {
      resize?.disconnect()
      u.destroy()
      chart.current = null
    }
  }, [dark])

  useEffect(() => {
    latest.current = props
    chart.current?.setData(props.columns)
  })

  return <div ref={container} className="vital-chart" aria-hidden="true" />
}

/**
 * The y axis: the data and the current thresholds, so their lines show, with
 * a little room above and below.
 */
function yRange(
  dataMin: number | null,
  dataMax: number | null,
  thresholds: Threshold[],
): [number, number] {
  const values = thresholds.flatMap((t) => [t.min_value, t.max_value])
  values.push(dataMin, dataMax)
  const known = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
  if (known.length === 0) return [0, 1]
  const min = Math.min(...known)
  const max = Math.max(...known)
  const pad = (max - min || Math.abs(max) || 1) * 0.1
  return [min - pad, max + pad]
}

function drawOverlays(u: uPlot, props: ChartProps, c: ReturnType<typeof colours>) {
  const { ctx, bbox } = u
  ctx.save()
  ctx.lineWidth = 1.5 * devicePixelRatio
  ctx.setLineDash([6 * devicePixelRatio, 4 * devicePixelRatio])
  for (const t of props.thresholds) {
    ctx.strokeStyle = t.severity === 'critical' ? c.critical : c.warning
    for (const v of [t.min_value, t.max_value]) {
      if (typeof v !== 'number') continue
      const y = u.valToPos(v, 'y', true)
      if (y < bbox.top || y > bbox.top + bbox.height) continue
      ctx.beginPath()
      ctx.moveTo(bbox.left, y)
      ctx.lineTo(bbox.left + bbox.width, y)
      ctx.stroke()
    }
  }
  ctx.setLineDash([])
  for (const a of props.alerts) {
    const x = u.valToPos(a.at / 1000, 'x', true)
    if (x < bbox.left || x > bbox.left + bbox.width) continue
    ctx.strokeStyle = ctx.fillStyle = a.severity === 'critical' ? c.critical : c.warning
    ctx.beginPath()
    ctx.moveTo(x, bbox.top)
    ctx.lineTo(x, bbox.top + bbox.height)
    ctx.stroke()
    // A small flag at the top, so markers stand out from the data.
    const s = 5 * devicePixelRatio
    ctx.beginPath()
    ctx.moveTo(x - s, bbox.top)
    ctx.lineTo(x + s, bbox.top)
    ctx.lineTo(x, bbox.top + s * 1.5)
    ctx.fill()
  }
  ctx.restore()
}
