import { act, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type uPlot from 'uplot'
import FakeUplot from '../test/fakeUplot'
import { setDarkMode } from '../test/fakeMatchMedia'
import { emptyThresholdRoutes, flushEffects, json, renderApp } from '../test/helpers'

const patient = { id: 'p1', display_name: 'Ada', ward: 'ICU', device_ids: ['d1'] }
const hrWarning = {
  metric: 'heart_rate',
  severity: 'warning',
  min_value: 50,
  max_value: 120,
  window_seconds: 30,
  updated_at: '2026-11-10T00:00:00Z',
}
const hrCritical = {
  ...hrWarning,
  severity: 'critical',
  min_value: null,
  max_value: 150,
  window_seconds: 0,
}

/** Answers with one bucket per minute of `hr` from the asked-for start up to now, as the API does. */
function telemetry(hr = 70, bucketSeconds = 60) {
  return (request: Request) => {
    const url = new URL(request.url)
    const from = Date.parse(url.searchParams.get('from')!)
    const to = Date.now()
    const points = []
    for (let t = from; t < to; t += bucketSeconds * 1000) {
      points.push({
        t: new Date(t).toISOString(),
        count: 60,
        heart_rate: { avg: hr, min: hr - 5, max: hr + 5 },
        spo2: { avg: 97, min: 96, max: 98 },
        temperature: null,
      })
    }
    return json({
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
      bucket_seconds: bucketSeconds,
      points,
    })
  }
}

/** The asked-for range, up to now: within a second of `ms` for a fresh request. */
function span(url: URL) {
  expect(url.searchParams.has('to')).toBe(false)
  return Math.round((Date.now() - Date.parse(url.searchParams.get('from')!)) / 1000) * 1000
}

function routes(overrides = {}) {
  return {
    'GET /v1/patients/p1': () => json(patient),
    'GET /v1/patients/p1/telemetry': telemetry(),
    'GET /v1/patients/p1/thresholds': () => json({ thresholds: [hrWarning, hrCritical] }),
    ...emptyThresholdRoutes('p1', 'ICU'),
    ...overrides,
  }
}

function telemetryCalls(fetch: ReturnType<typeof renderApp>['fetch']) {
  return fetch.mock.calls
    .map(([r]) => new URL(r.url))
    .filter((u) => u.pathname === '/v1/patients/p1/telemetry')
}

/** The chart for a vital: FakeUplot instances are made in page order (HR, SpO₂, temperature). */
function chart(index: number) {
  const live = FakeUplot.instances.filter((c) => !c.destroyed)
  return live[index]
}

/**
 * Waits for the three vitals' charts. Each is made in an effect after its
 * figure renders, which can run after findByRole has found the figure.
 */
async function chartsShown() {
  await screen.findByRole('figure', { name: 'Heart rate' })
  const shown = () =>
    screen
      .getAllByRole('figure')
      .every((figure) =>
        FakeUplot.instances.some((c) => !c.destroyed && figure.contains(c.target!)),
      )
  await flushEffects(shown)
  expect(screen.getAllByRole('figure')).toHaveLength(3)
  expect(shown()).toBe(true)
}

async function vitalsSection() {
  return screen.findByRole('region', { name: 'Vitals' })
}

function caption(title: string) {
  return within(screen.getByRole('figure', { name: title })).getByText(/^Last/)
}

afterEach(() => {
  vi.useRealTimers()
})

describe('patient vitals history', () => {
  it('shows the last hour by default, with the current thresholds, in words too', async () => {
    const { fetch } = renderApp({ path: '/patients/p1', routes: routes() })
    await chartsShown()
    expect(span(telemetryCalls(fetch)[0])).toBe(60 * 60_000)
    expect(screen.getByRole('button', { name: '1 h' })).toHaveAttribute('aria-pressed', 'true')
    expect(caption('Heart rate')).toHaveTextContent(
      'Last hour: average 70 bpm, from 65 to 75 bpm. Alerts now: warning below 50 or above 120 bpm (30 s average); critical above 150 bpm. No alerts in this range since this page was opened.',
    )
    expect(caption('Temperature')).toHaveTextContent('Last hour: no readings.')
    expect(chart(0).data[1]).toHaveLength(60)
  })

  it.each([
    ['15 min', 15 * 60_000],
    ['24 h', 24 * 60 * 60_000],
    ['7 d', 7 * 24 * 60 * 60_000],
  ])('loads %s when chosen', async (label, ms) => {
    const { fetch } = renderApp({ path: '/patients/p1', routes: routes() })
    await chartsShown()
    await userEvent.click(screen.getByRole('button', { name: label }))
    await vi.waitFor(() => expect(telemetryCalls(fetch)).toHaveLength(2))
    expect(span(telemetryCalls(fetch)[1])).toBe(ms)
    expect(screen.getByRole('button', { name: label })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: '1 h' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('shows a range loaded in the last 5 minutes again without loading it', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    const { fetch, live } = renderApp({ path: '/patients/p1', routes: routes() })
    await chartsShown()
    const socket = live.socket
    socket.open()
    await act(async () => {})
    socket.receive({ subscribed: {} })
    const choose = async (label: string, calls: number) => {
      await userEvent.click(screen.getByRole('button', { name: label }))
      await vi.waitFor(() => expect(telemetryCalls(fetch)).toHaveLength(calls))
      await vi.waitFor(() => expect(caption('Heart rate')).toHaveTextContent(captions[label]))
    }
    const captions: Record<string, string> = { '1 h': 'Last hour:', '24 h': 'Last 24 hours:' }

    // Connected, but the patient's subscribe not yet answered: frames may be missed.
    await choose('24 h', 2)
    await choose('1 h', 3)
    // Answered, but without the patient (left out to fit the API's limits): still not live.
    socket.receive({ subscribed: { patientIds: [] } })
    await choose('24 h', 4)
    await choose('1 h', 5)
    await choose('24 h', 6)
    socket.receive({ subscribed: { patientIds: ['p1'] } })
    await choose('1 h', 7)
    await choose('24 h', 8)
    await choose('1 h', 8)
    // Reused, and shown at once, never as "updating" to it, even for a render.
    const added: string[] = []
    const observer = new MutationObserver((records) =>
      records.forEach((r) => r.addedNodes.forEach((n) => added.push(n.textContent ?? ''))),
    )
    observer.observe(document.body, { childList: true, subtree: true })
    await userEvent.click(screen.getByRole('button', { name: '24 h' }))
    await act(async () => {})
    observer.disconnect()
    expect(caption('Heart rate')).toHaveTextContent(captions['24 h'])
    expect(added.filter((text) => text.includes('Updating to'))).toEqual([])
    expect(telemetryCalls(fetch)).toHaveLength(8)
    await choose('1 h', 8)
    expect(chart(0).data[1]).toHaveLength(60)

    act(() => vi.advanceTimersByTime(5 * 60_000))
    await choose('24 h', 9)
    // After an outage, none is reused.
    socket.serverClose(1011)
    await act(async () => {})
    await choose('1 h', 10)
  })

  it('keeps the charts while a newly chosen range loads, saying they’re the last range', async () => {
    let answer24h: (() => void) | undefined
    const { fetch } = renderApp({
      path: '/patients/p1',
      routes: routes({
        'GET /v1/patients/p1/telemetry': (request: Request) =>
          span(new URL(request.url)) === 60 * 60_000
            ? telemetry()(request)
            : new Promise<Response>((resolve) => {
                answer24h = () => resolve(telemetry()(request))
              }),
      }),
    })
    await chartsShown()
    await userEvent.click(screen.getByRole('button', { name: '24 h' }))
    await vi.waitFor(() => expect(telemetryCalls(fetch)).toHaveLength(2))

    expect(
      screen.getByText('Updating to last 24 hours: showing last hour until then.'),
    ).toHaveAttribute('role', 'status')
    expect(screen.queryByText('Loading vitals…')).not.toBeInTheDocument()
    expect(screen.getByRole('figure', { name: 'Heart rate' })).toHaveAttribute('aria-busy', 'true')
    expect(caption('Heart rate')).toHaveTextContent(/^Last hour:/)
    expect(screen.getByRole('button', { name: '24 h' })).toHaveAttribute('aria-pressed', 'true')

    act(() => answer24h!())
    await vi.waitFor(() => expect(caption('Heart rate')).toHaveTextContent(/^Last 24 hours:/))
    expect(screen.queryByText(/^Updating to/)).not.toBeInTheDocument()
    expect(screen.getByRole('figure', { name: 'Heart rate' })).toHaveAttribute('aria-busy', 'false')
  })

  it('adds live frames to the charts, and marks alerts that arrive', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    const { live } = renderApp({ path: '/patients/p1', routes: routes() })
    await chartsShown()
    const socket = live.socket
    socket.open()
    await act(async () => {}) // the token
    socket.receive({ subscribed: {} }) // authenticated: now it subscribes
    // (protojson leaves out the empty ward list)
    expect(socket.sent).toContainEqual({ subscribe: { patientIds: ['p1'] } })
    socket.receive({ subscribed: { patientIds: ['p1'] } })
    expect(screen.getByText(/^Updating live\./)).toBeInTheDocument()

    const before = chart(0).data[0].length
    const sentAt = new Date(Date.now() + 1_000).toISOString()
    socket.receive({ telemetry: { patientId: 'p1', deviceId: 'd1', sentAt, heartRateBpm: 130 } })
    socket.receive({
      alert: {
        alertId: 'a1',
        patientId: 'p1',
        metric: 'METRIC_HEART_RATE',
        severity: 'SEVERITY_WARNING',
        value: 130,
        threshold: 120,
        hops: { sentAt },
      },
    })
    act(() => vi.advanceTimersByTime(1_000))
    const [t, avg] = chart(0).data as number[][]
    expect(t.length).toBe(before + 1)
    expect(avg[avg.length - 1]).toBe(130)
    expect(caption('Heart rate')).toHaveTextContent(
      '1 alert in this range since this page was opened.',
    )
    expect(caption('SpO₂')).toHaveTextContent('No alerts in this range since this page was opened.')
  })

  it('moves the window on, dropping buckets that have left it', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    renderApp({ path: '/patients/p1', routes: routes() })
    await chartsShown()
    await userEvent.click(screen.getByRole('button', { name: '15 min' }), {
      advanceTimers: vi.advanceTimersByTime,
    })
    await vi.waitFor(() => expect(chart(0).data[0]).toHaveLength(15))
    for (let i = 0; i < 300; i++) act(() => vi.advanceTimersByTime(1_000))
    // 5 minutes on, the first 5 one-minute buckets have left the window.
    expect(chart(0).data[0]).toHaveLength(10)
  })

  it('says when live updates are paused', async () => {
    const { live } = renderApp({ path: '/patients/p1', routes: routes() })
    await chartsShown()
    live.socket.open()
    await act(async () => {})
    live.socket.receive({ subscribed: {} })
    live.socket.serverClose(1001)
    expect(screen.getByText(/Live updates paused while reconnecting/)).toBeInTheDocument()
  })

  it('says when live updates are paused over the account’s limits (4429)', async () => {
    const { live } = renderApp({ path: '/patients/p1', routes: routes() })
    await chartsShown()
    live.socket.open()
    await act(async () => {})
    live.socket.receive({ subscribed: {} })
    live.socket.serverClose(4429)
    expect(
      screen.getByText(/Live updates paused: this account is over PulseSync's live-data limits/),
    ).toBeInTheDocument()
  })

  it('offers to try again when the history can’t be loaded', async () => {
    let calls = 0
    renderApp({
      path: '/patients/p1',
      routes: routes({
        'GET /v1/patients/p1/telemetry': (r: Request) =>
          calls++ === 0 ? json({ error: 'busy', message: 'busy' }, 503) : telemetry()(r),
      }),
    })
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load the vitals.")
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('figure', { name: 'Heart rate' })).toBeInTheDocument()
  })

  it('gives thresholds as set, not rounded like the readings', async () => {
    renderApp({
      path: '/patients/p1',
      routes: routes({
        'GET /v1/patients/p1/thresholds': () =>
          json({
            thresholds: [{ ...hrCritical, metric: 'spo2', min_value: 92.5, max_value: null }],
          }),
      }),
    })
    await screen.findByRole('figure', { name: 'SpO₂' })
    expect(caption('SpO₂')).toHaveTextContent('Alerts now: critical below 92.5 %.')
  })

  it('still shows the history when the thresholds can’t be loaded', async () => {
    renderApp({
      path: '/patients/p1',
      routes: routes({
        'GET /v1/patients/p1/thresholds': () => json({ error: 'internal', message: 'x' }, 500),
      }),
    })
    // The thresholds section below says so too; this is the charts' own message.
    expect(await within(await vitalsSection()).findByRole('alert')).toHaveTextContent(
      "Couldn't load the alert thresholds.",
    )
    expect(await screen.findByRole('figure', { name: 'Heart rate' })).toBeInTheDocument()
    expect(caption('Heart rate')).not.toHaveTextContent('Alerts now')
  })

  it('focuses its own “Try again” after the thresholds fail again, not the section’s below', async () => {
    renderApp({
      path: '/patients/p1',
      routes: routes({
        'GET /v1/patients/p1/thresholds': () => json({ error: 'internal', message: 'x' }, 500),
      }),
    })
    const vitals = await vitalsSection()
    await within(vitals).findByRole('alert')
    // The section below shares the rules, and so their error.
    const thresholds = screen.getByRole('region', { name: 'Alert thresholds' })
    expect(await within(thresholds).findByRole('alert')).toHaveTextContent(
      "Couldn't load the alert thresholds.",
    )
    await userEvent.click(within(vitals).getByRole('button', { name: 'Try again' }))
    await vi.waitFor(() =>
      expect(within(vitals).getByRole('button', { name: 'Try again' })).toHaveFocus(),
    )
  })

  it('draws the thresholds and alert markers', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    const { live } = renderApp({ path: '/patients/p1', routes: routes() })
    await chartsShown()
    live.socket.open()
    await act(async () => {})
    live.socket.receive({ subscribed: {} })
    live.socket.receive({ subscribed: { patientIds: ['p1'] } }) // the subscribe's reply
    const alertMs = Date.now() - 60_000
    live.socket.receive({
      alert: {
        alertId: 'a1',
        patientId: 'p1',
        metric: 'METRIC_HEART_RATE',
        severity: 'SEVERITY_CRITICAL',
        hops: { sentAt: new Date(alertMs).toISOString() },
      },
    })
    act(() => vi.advanceTimersByTime(1_000))

    const lines: [number, number, number, number, string][] = []
    let from: [number, number] = [0, 0]
    const ctx = {
      save() {},
      restore() {},
      setLineDash() {},
      beginPath() {},
      fill() {},
      moveTo(x: number, y: number) {
        from = [x, y]
      },
      lineTo(x: number, y: number) {
        lines.push([...from, x, y, ctx.strokeStyle])
        from = [x, y]
      },
      stroke() {},
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 0,
    }
    // y = value, x = seconds since the alert, on a 0–1000 px plot: easy to check.
    const alertAt = alertMs / 1000
    const u = {
      ctx,
      bbox: { left: 0, top: 0, width: 1000, height: 1000 },
      valToPos: (v: number, scale: string) => (scale === 'y' ? v : v - alertAt + 500),
    }
    const draw = chart(0).opts.hooks!.draw![0] as (u: uPlot) => void
    draw(u as unknown as uPlot)
    // Threshold lines span the plot; the alert's flag is a short line at the top.
    // In the rule's or alert's severity colour (jsdom has no stylesheet: the fallbacks).
    const horizontal = lines
      .filter(([x1, , x2]) => x1 === 0 && x2 === 1000)
      .map(([, y, , , colour]) => [y, colour])
    expect(horizontal.sort(([a], [b]) => Number(a) - Number(b))).toEqual([
      [50, '#b54708'],
      [120, '#b54708'],
      [150, '#b42318'],
    ])
    const vertical = lines.filter(([x1, , x2]) => x1 === x2)
    expect(vertical).toEqual([[500, 0, 500, 1000, '#b42318']])

    // A threshold off the chart's scale isn't drawn over the axes.
    lines.length = 0
    draw({ ...u, bbox: { ...u.bbox, height: 130 } } as unknown as uPlot)
    const shown = lines.filter(([x1, , x2]) => x1 === 0 && x2 === 1000).map(([, y]) => y)
    expect(shown.sort((a, b) => a - b)).toEqual([50, 120])
  })

  it('stops the live feed and charts on leaving the page', async () => {
    const { live, unmount } = renderApp({ path: '/patients/p1', routes: routes() })
    await chartsShown()
    const socket = live.socket
    socket.open()
    unmount()
    expect(socket.closedWith).not.toBeNull()
    expect(FakeUplot.instances.every((c) => c.destroyed)).toBe(true)
  })

  it('scales the y axis to show the current thresholds as well as the data', async () => {
    renderApp({ path: '/patients/p1', routes: routes() })
    await chartsShown()
    const range = chart(0).opts.scales!.y!.range as uPlot.Range.Function
    const [min, max] = range(chart(0) as unknown as uPlot, 65, 75, 'y')
    expect(min).toBeLessThan(50)
    expect(max).toBeGreaterThan(150)
    // Temperature has no rules here: the data alone, padded.
    const [tMin, tMax] = (chart(2).opts.scales!.y!.range as uPlot.Range.Function)(
      chart(2) as unknown as uPlot,
      36,
      37,
      'y',
    )
    expect([tMin, tMax]).toEqual([35.9, 37.1])
  })

  it('marks a warning alert in the warning colour', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    const { live } = renderApp({ path: '/patients/p1', routes: routes() })
    await chartsShown()
    live.socket.open()
    await act(async () => {})
    live.socket.receive({ subscribed: {} })
    live.socket.receive({ subscribed: { patientIds: ['p1'] } }) // the subscribe's reply
    live.socket.receive({
      alert: {
        alertId: 'a1',
        patientId: 'p1',
        metric: 'METRIC_HEART_RATE',
        severity: 'SEVERITY_WARNING',
        hops: { sentAt: new Date(Date.now() - 60_000).toISOString() },
      },
    })
    act(() => vi.advanceTimersByTime(1_000))
    const ctx = {
      save() {},
      restore() {},
      setLineDash() {},
      beginPath() {},
      fill() {},
      moveTo() {},
      lineTo() {},
      stroke() {},
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 0,
    }
    const u = { ctx, bbox: { left: 0, top: 0, width: 1e15, height: 0 }, valToPos: (v: number) => v }
    ;(chart(0).opts.hooks!.draw![0] as (u: uPlot) => void)(u as unknown as uPlot)
    expect(ctx.fillStyle).toBe('#b54708')
  })

  it('draws the charts again in dark mode’s colours when it changes', async () => {
    renderApp({ path: '/patients/p1', routes: routes() })
    await chartsShown()
    const before = FakeUplot.instances.slice()
    document.documentElement.style.setProperty('--accent', '#2dd4bf')
    onTestFinished(() => {
      document.documentElement.style.removeProperty('--accent')
    })
    act(() => setDarkMode(true))
    expect(before.every((c) => c.destroyed)).toBe(true)
    expect(chart(0).opts.series[1].stroke).toBe('#2dd4bf')
    expect(chart(0).data).toEqual(before[0].data)
  })

  /** Drops the live feed (with `code`) and brings it back, as after an outage. */
  async function outageAndBack(live: ReturnType<typeof renderApp>['live'], code = 1006) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    live.socket.open()
    await act(async () => {})
    live.socket.receive({ subscribed: {} })
    live.socket.serverClose(code)
    act(() => vi.advanceTimersByTime(90_000))
    expect(live.sockets).toHaveLength(2)
    live.socket.open()
    await act(async () => {})
    live.socket.receive({ subscribed: {} })
    live.socket.receive({ subscribed: { patientIds: ['p1'] } }) // the subscribe's reply
    vi.useRealTimers()
  }

  it('loads the history again when live updates are back after a pause over the account’s limits', async () => {
    const { fetch, live } = renderApp({ path: '/patients/p1', routes: routes() })
    await chartsShown()
    await outageAndBack(live, 4429)
    await vi.waitFor(() => expect(telemetryCalls(fetch)).toHaveLength(2))
  })

  it('loads the history again when live updates are back, keeping the charts meanwhile', async () => {
    let release = () => {}
    let calls = 0
    const { fetch, live } = renderApp({
      path: '/patients/p1',
      routes: routes({
        'GET /v1/patients/p1/telemetry': async (r: Request) => {
          if (calls++ > 0) await new Promise<void>((resolve) => (release = resolve))
          return telemetry()(r)
        },
      }),
    })
    await chartsShown()
    // Those shown: StrictMode made and destroyed others.
    const charts = FakeUplot.instances.filter((c) => !c.destroyed)
    expect(charts).toHaveLength(3)
    await outageAndBack(live)
    await vi.waitFor(() => expect(telemetryCalls(fetch)).toHaveLength(2))
    // Still loading: the same charts, not "Loading vitals…".
    expect(screen.queryByText('Loading vitals…')).not.toBeInTheDocument()
    expect(charts.every((c) => !c.destroyed)).toBe(true)
    await act(async () => release())
    expect(charts.every((c) => !c.destroyed)).toBe(true)
    expect(screen.getAllByRole('figure')).toHaveLength(3)
  })

  it('keeps the charts if loading again after an outage fails, offering to try again', async () => {
    let calls = 0
    const { fetch, live } = renderApp({
      path: '/patients/p1',
      routes: routes({
        'GET /v1/patients/p1/telemetry': (r: Request) =>
          calls++ === 1 ? json({ error: 'busy', message: 'busy' }, 503) : telemetry()(r),
      }),
    })
    await chartsShown()
    await outageAndBack(live)
    await vi.waitFor(() => expect(telemetryCalls(fetch)).toHaveLength(2))
    expect(
      await screen.findByText("Couldn't refresh the vitals: the charts may have a gap."),
    ).toBeInTheDocument()
    expect(screen.getAllByRole('figure')).toHaveLength(3)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    const retry = screen.getByRole('button', { name: 'Try again' })
    expect(retry).not.toHaveFocus()
    await userEvent.click(retry)
    await vi.waitFor(() => expect(telemetryCalls(fetch)).toHaveLength(3))
    await vi.waitFor(() =>
      expect(screen.queryByText(/Couldn't refresh the vitals/)).not.toBeInTheDocument(),
    )
    expect(screen.getAllByRole('figure')).toHaveLength(3)
  })

  it('doesn’t move focus when loading again after an outage fails, with no charts yet', async () => {
    const { fetch, live } = renderApp({
      path: '/patients/p1',
      routes: routes({
        'GET /v1/patients/p1/telemetry': () => json({ error: 'busy', message: 'busy' }, 503),
      }),
    })
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load the vitals.")
    const range = screen.getByRole('button', { name: '24 h' })
    range.focus()
    await outageAndBack(live)
    await vi.waitFor(() => expect(telemetryCalls(fetch)).toHaveLength(2))
    await screen.findByRole('button', { name: 'Try again' })
    expect(range).toHaveFocus()
    // The user's own retry failing again does take focus, as elsewhere.
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await vi.waitFor(() => expect(telemetryCalls(fetch)).toHaveLength(3))
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Try again' })).toHaveFocus())
  })

  it('says it couldn’t load the thresholds when their reply is unusable', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    renderApp({
      path: '/patients/p1',
      routes: routes({ 'GET /v1/patients/p1/thresholds': () => json({ rules: [] }) }),
    })
    // The thresholds section below says so too; this is the charts' own message.
    expect(await within(await vitalsSection()).findByRole('alert')).toHaveTextContent(
      "Couldn't load the alert thresholds.",
    )
    // The cause, for whoever looks in devtools.
    expect(logged).toHaveBeenCalledWith(new Error('Unusable thresholds reply: bad thresholds'))
    expect(await screen.findByRole('figure', { name: 'Heart rate' })).toBeInTheDocument()
  })

  it('starts afresh for another patient on the same live connection: new charts and no old alerts', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    const { live, navigate } = renderApp({
      path: '/patients/p1',
      routes: routes({
        'GET /v1/patients/p2': () => json({ ...patient, id: 'p2', display_name: 'Bo' }),
        'GET /v1/patients/p2/telemetry': telemetry(),
        'GET /v1/patients/p2/thresholds': () => json({ thresholds: [] }),
        ...emptyThresholdRoutes('p2', 'ICU'),
      }),
    })
    await chartsShown()
    const first = live.socket
    first.open()
    await act(async () => {})
    first.receive({ subscribed: {} })
    first.receive({ subscribed: { patientIds: ['p1'] } }) // the subscribe's reply
    first.receive({
      alert: {
        alertId: 'a1',
        patientId: 'p1',
        metric: 'METRIC_HEART_RATE',
        severity: 'SEVERITY_WARNING',
      },
    })
    act(() => vi.advanceTimersByTime(1_000))
    expect(caption('Heart rate')).toHaveTextContent('1 alert')
    // Those shown: StrictMode made and destroyed others.
    const charts = FakeUplot.instances.filter((c) => !c.destroyed)
    expect(charts).toHaveLength(3)

    await navigate('/patients/p2')
    await screen.findByRole('heading', { name: 'Bo' })
    await chartsShown()
    expect(charts.every((c) => c.destroyed)).toBe(true)
    expect(caption('Heart rate')).toHaveTextContent('No alerts')
    await flushEffects(() => first.sent.length > 2)
    expect(live.sockets).toEqual([first])
    expect(first.closedWith).toBeNull()
    expect(first.sent.at(-1)).toEqual({ subscribe: { patientIds: ['p2'] } })
    // The first patient's events, still on their way, aren't this one's.
    first.receive({
      alert: {
        alertId: 'a2',
        patientId: 'p1',
        metric: 'METRIC_HEART_RATE',
        severity: 'SEVERITY_WARNING',
      },
    })
    act(() => vi.advanceTimersByTime(1_000))
    expect(caption('Heart rate')).toHaveTextContent('No alerts')
  })

  it('says it couldn’t load the vitals when the reply is unusable', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    renderApp({
      path: '/patients/p1',
      routes: routes({
        'GET /v1/patients/p1/telemetry': () =>
          json({ from: 'x', to: new Date().toISOString(), bucket_seconds: 0, points: [] }),
      }),
    })
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load the vitals.")
  })
})
