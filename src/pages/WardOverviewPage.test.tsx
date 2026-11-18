import { act, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { json, renderApp } from '../test/helpers'

const second = 1000
const patients = [
  { id: 'p1', display_name: 'Ada', ward: 'ICU', device_ids: ['d1'] },
  { id: 'p2', display_name: 'Bo', ward: 'ICU', device_ids: ['d2'] },
  { id: 'p3', display_name: 'Cy', ward: null, device_ids: ['d3'] },
]
const hrCritical = {
  metric: 'heart_rate',
  severity: 'critical',
  min_value: 40,
  max_value: 150,
  window_seconds: 0,
  updated_at: '2026-11-10T00:00:00Z',
}
const spo2Critical = { ...hrCritical, metric: 'spo2', min_value: 90, max_value: null }
const routes = {
  'GET /v1/wards': () => json({ wards: [{ name: 'ICU', patients: 2 }] }),
  'GET /v1/patients': () => json({ patients }),
  // Fetched when an alert arrives, for its rule's bounds.
  'GET /v1/patients/p1/thresholds': () => json({ thresholds: [hrCritical, spo2Critical] }),
}

/**
 * The page's live feed's first socket, once its effect has run: the ward
 * cards can render before it does (it did on a cold CI run).
 */
async function firstSocket(live: ReturnType<typeof renderApp>['live']) {
  for (let i = 0; i < 20 && live.sockets.length === 0; i++) await act(async () => {})
  expect(live.sockets.length).toBeGreaterThan(0)
  return live.sockets[0]
}

function wait(ms: number) {
  act(() => vi.advanceTimersByTime(ms))
}

/** Renders the overview with a fake clock and completes the live feed's handshake. */
async function live(options: Parameters<typeof renderApp>[0] = {}) {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
  const app = renderApp({ routes, ...options })
  await screen.findByRole('article', { name: 'ICU' })
  const socket = await firstSocket(app.live)
  socket.open()
  await act(async () => {}) // the token
  socket.receive({ subscribed: {} })
  return { ...app, socket }
}

function frame(patientId: string, vitals: object) {
  return {
    telemetry: { patientId, deviceId: 'd1', ingestedAt: new Date().toISOString(), ...vitals },
  }
}

const criticalSpO2 = {
  alert: {
    alertId: 'a1',
    patientId: 'p1',
    metric: 'METRIC_SPO2',
    value: 82,
    threshold: 90,
    severity: 'SEVERITY_CRITICAL',
  },
}

function tile(name: string) {
  return screen.getByRole('listitem', { name: new RegExp(`^${name}:`) })
}

afterEach(() => {
  vi.useRealTimers()
})

describe('live ward overview', () => {
  it('subscribes to the wards and to patients without one', async () => {
    const { socket, auth } = await live()
    expect(socket.url).toBe('ws://api.test/v1/live')
    expect(socket.sent).toEqual([
      { auth: { token: 'token-for-uid-nurse' } },
      { subscribe: { wards: ['ICU'], patientIds: ['p3'] } },
    ])
    expect(auth.backend.getToken).toHaveBeenCalled()
  })

  it('links each ward to its page, but not the patients with no ward', async () => {
    await live()
    const icu = screen.getByRole('article', { name: 'ICU' })
    expect(within(icu).getByRole('link', { name: 'ICU' })).toHaveAttribute('href', '/wards/ICU')
    const noWard = screen.getByRole('article', { name: 'No ward' })
    expect(within(within(noWard).getByRole('heading')).queryByRole('link')).not.toBeInTheDocument()
  })

  it('shows live vitals on each patient’s tile', async () => {
    const { socket } = await live()
    expect(tile('Ada')).toHaveTextContent('Waiting for data')
    socket.receive(frame('p1', { heartRateBpm: 72, spo2Percent: 97, temperatureCelsius: 36.84 }))
    wait(second)
    expect(tile('Ada')).toHaveTextContent('Normal')
    expect(tile('Ada')).toHaveTextContent('72 bpm')
    expect(tile('Ada')).toHaveTextContent('97 %')
    expect(tile('Ada')).toHaveTextContent('36.8 °C')
    expect(within(tile('Ada')).getByRole('link', { name: 'Ada' })).toHaveAttribute(
      'href',
      '/patients/p1',
    )
  })

  it('turns a tile critical on an injected anomaly and lists it under active alerts', async () => {
    const { socket } = await live()
    socket.receive(frame('p1', { spo2Percent: 82 }))
    socket.receive(criticalSpO2)
    wait(second)
    expect(tile('Ada')).toHaveTextContent('Critical')
    expect(tile('Ada')).toHaveClass('tile-critical')
    const panel = screen.getByRole('complementary', { name: /Active alerts/ })
    expect(panel).toHaveTextContent('Critical')
    expect(panel).toHaveTextContent('SpO₂ 82 % (below 90 %)')
    expect(within(panel).getByRole('link', { name: 'Ada' })).toHaveAttribute('href', '/patients/p1')

    // Back in range: the tile clears 60 s after the last low reading.
    for (let i = 0; i < 60; i++) {
      socket.receive(frame('p1', { spo2Percent: 97 }))
      wait(second)
    }
    expect(tile('Ada')).toHaveTextContent('Normal')
    expect(panel).toHaveTextContent('No active alerts')
  })

  it('marks a patient whose frames stop as having no signal', async () => {
    const { socket } = await live()
    socket.receive(frame('p1', { heartRateBpm: 72 }))
    wait(9 * second)
    expect(tile('Ada')).toHaveTextContent('Normal')
    wait(second)
    expect(tile('Ada')).toHaveTextContent('No signal')
    expect(tile('Ada')).toHaveTextContent('72 bpm')
  })

  it('says when live data is interrupted, showing tiles as out of date, not normal', async () => {
    const { socket } = await live()
    socket.receive(frame('p1', { heartRateBpm: 72 }))
    socket.serverClose(1006)
    expect(screen.getByRole('status')).toHaveTextContent('Live data interrupted')
    wait(30 * second)
    expect(tile('Ada')).toHaveTextContent('Out of date')
    expect(tile('Ada')).toHaveTextContent('72 bpm')
  })

  it('keeps a critical alert through an outage, and clears it only after 60 s back in range', async () => {
    // Every timer is fake here, including the reconnect delay, so this doesn't
    // depend on real time; the page is waited for by flushing promises.
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    })
    const app = renderApp({ routes })
    for (let i = 0; i < 20 && !screen.queryByRole('article', { name: 'ICU' }); i++) {
      await act(async () => {})
    }
    const feed = app.live
    const socket = await firstSocket(feed)
    socket.open()
    await act(async () => {})
    socket.receive({ subscribed: {} })
    socket.receive(frame('p1', { spo2Percent: 82 }))
    socket.receive(criticalSpO2)
    socket.serverClose(1006)
    wait(3 * 60 * second) // a long outage
    expect(tile('Ada')).toHaveTextContent('Critical')
    // Back: the next socket connects, and the vital is in range again.
    expect(feed.sockets).toHaveLength(2)
    const next = feed.socket
    next.open()
    await act(async () => {})
    next.receive({ subscribed: {} })
    for (let i = 0; i < 59; i++) {
      next.receive(frame('p1', { spo2Percent: 97 }))
      wait(second)
    }
    expect(tile('Ada')).toHaveTextContent('Critical')
    wait(2 * second)
    expect(tile('Ada')).toHaveTextContent('Normal')
  })

  it('judges an alert on both bounds of its rule, from the patient’s thresholds', async () => {
    const { socket, fetch } = await live()
    socket.receive(frame('p1', { heartRateBpm: 160 }))
    socket.receive({
      alert: {
        alertId: 'hr',
        patientId: 'p1',
        metric: 'METRIC_HEART_RATE',
        value: 160,
        threshold: 150,
        severity: 'SEVERITY_CRITICAL',
      },
    })
    await act(async () => {}) // the thresholds request
    expect(fetch.mock.calls.map(([r]) => new URL(r.url).pathname)).toContain(
      '/v1/patients/p1/thresholds',
    )
    // Now bradycardic: under the same rule's lower bound (40), so still critical.
    for (let i = 0; i < 70; i++) {
      socket.receive(frame('p1', { heartRateBpm: 35 }))
      wait(second)
    }
    expect(tile('Ada')).toHaveTextContent('Critical')
  })

  it('says when the server refuses the live-data request, and stops trying', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { socket, live: feed } = await live()
    socket.serverClose(4400)
    expect(screen.getByRole('alert')).toHaveTextContent('The server refused the live-data request')
    wait(5 * 60 * second)
    expect(feed.sockets).toHaveLength(1)
  })

  it('says when the account isn’t allowed live data', async () => {
    const { socket } = await live()
    socket.serverClose(4403)
    expect(screen.getByRole('alert')).toHaveTextContent("Live data isn't available")
  })

  it('marks patients the server didn’t cover', async () => {
    const { socket } = await live()
    socket.receive({ subscribed: { patientIds: ['p1', 'p3'] } })
    wait(second)
    expect(tile('Bo')).toHaveTextContent('Not live')
    expect(tile('Ada')).not.toHaveTextContent('Not live')
  })

  it('treats a patient as live once an event arrives, and never hides an alert', async () => {
    const { socket } = await live()
    socket.receive({ subscribed: { patientIds: ['p3'] } }) // a stale snapshot without p1 or p2
    socket.receive(frame('p2', { heartRateBpm: 70 }))
    socket.receive(criticalSpO2)
    wait(second)
    expect(tile('Bo')).toHaveTextContent('Normal')
    expect(tile('Ada')).toHaveTextContent('Critical')
  })

  it('leaves out ward names the server would reject', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    const app = renderApp({
      routes: {
        'GET /v1/wards': () =>
          json({
            wards: [
              { name: 'ICU', patients: 1 },
              { name: '', patients: 1 },
            ],
          }),
        'GET /v1/patients': () => json({ patients: [patients[0]] }),
      },
    })
    await screen.findByRole('article', { name: 'ICU' })
    const socket = await firstSocket(app.live)
    socket.open()
    await act(async () => {})
    socket.receive({ subscribed: {} })
    expect(socket.sent[1]).toEqual({ subscribe: { wards: ['ICU'] } })
  })

  it('says alerts from before the page opened can take a while to appear', async () => {
    await live()
    expect(screen.getByRole('complementary', { name: /Active alerts/ })).toHaveTextContent(
      'can take up to 5 minutes to appear',
    )
  })

  it('keeps one connection open under StrictMode', async () => {
    const { live: feed } = await live({ strict: true })
    const open = feed.sockets.filter((s) => s.closedWith === null)
    expect(open).toHaveLength(1)
    expect(open[0]).toBe(feed.socket)
  })

  it('closes the feed on sign-out and handles nothing after it', async () => {
    const { socket, live: feed } = await live()
    await act(async () => {
      await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    })
    expect(socket.closedWith).toBe(1000)
    await screen.findByRole('heading', { name: 'Sign in to PulseSync' })
    // A late message on the closed socket changes nothing and opens nothing.
    socket.receive(frame('p1', { heartRateBpm: 200 }))
    socket.serverClose(1006)
    wait(60 * second)
    expect(feed.sockets).toHaveLength(1)
  })

  it('closes the feed on an idle sign-out', async () => {
    const { socket } = await live()
    wait(15 * 60 * second)
    expect(socket.closedWith).toBe(1000)
  })
})
