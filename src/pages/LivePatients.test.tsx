import { act, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { flushEffects, json, noSocket, renderApp } from '../test/helpers'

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
  // The ward page asks for the ward's patients; the page for patients with
  // no ward asks for those.
  'GET /v1/patients': (request: Request) => {
    const query = new URL(request.url).searchParams
    return json({
      patients: patients.filter((p) =>
        query.get('unassigned') === 'true' ? !p.ward : p.ward === query.get('ward'),
      ),
    })
  },
  // The ward page's thresholds section.
  'GET /v1/wards/ICU/thresholds': () => json({ thresholds: [] }),
  'GET /v1/wards/ICU/thresholds/changes': () => json({ changes: [] }),
  'GET /v1/thresholds/defaults': () => json({ thresholds: [] }),
  // Fetched when an alert arrives, for its rule's bounds.
  'GET /v1/patients/p1/thresholds': () => json({ thresholds: [hrCritical, spo2Critical] }),
}

/**
 * The page's live feed's first socket, once its effect has run: the tiles
 * can render before it does (they did on a cold CI run).
 */
async function firstSocket(live: ReturnType<typeof renderApp>['live']) {
  await flushEffects(() => live.sockets.length > 0)
  expect(live.sockets.length).toBeGreaterThan(0)
  return live.sockets[0]
}

function wait(ms: number) {
  act(() => vi.advanceTimersByTime(ms))
}

/** Renders a ward's page with a fake clock and completes the live feed's handshake. */
async function live(options: Parameters<typeof renderApp>[0] = {}) {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
  const app = renderApp({ path: '/wards/ICU', routes, ...options })
  await screen.findByRole('listitem', { name: /^Ada:/ })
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

describe("a ward's live patients", () => {
  it("loads only the ward's patients, and subscribes to the ward", async () => {
    const { socket, auth, fetch } = await live()
    expect(socket.url).toBe('ws://api.test/v1/live')
    expect(socket.sent).toEqual([
      { auth: { token: 'token-for-uid-nurse' } },
      { subscribe: { wards: ['ICU'] } },
    ])
    expect(auth.backend.getToken).toHaveBeenCalled()
    const asked = fetch.mock.calls
      .map(([r]) => new URL(r.url))
      .filter((u) => u.pathname === '/v1/patients')
    expect(asked.map((u) => u.search)).toEqual(['?ward=ICU'])
    expect(screen.getAllByRole('listitem', { name: /:/ }).map((t) => t.ariaLabel)).toEqual([
      'Ada: Waiting for data',
      'Bo: Waiting for data',
    ])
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

  it('links each tile to its patient, encoding the ID', async () => {
    await live({
      routes: {
        ...routes,
        'GET /v1/patients': () =>
          json({ patients: [{ id: 'p/1', display_name: 'Ada', ward: 'ICU', device_ids: [] }] }),
      },
    })
    expect(within(tile('Ada')).getByRole('link', { name: 'Ada' })).toHaveAttribute(
      'href',
      '/patients/p%2F1',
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

  it('shows a device disconnect alert on the tile and under active alerts until it clears', async () => {
    const { socket } = await live()
    socket.receive(frame('p1', { heartRateBpm: 72 }))
    const lastFrameAt = new Date().toISOString()
    wait(6 * second)
    socket.receive({
      deviceStatus: { deviceId: 'd1', state: 'DEVICE_STATE_DISCONNECTED', lastSeenAt: lastFrameAt },
    })
    socket.receive({
      alert: {
        alertId: 'x1',
        patientId: 'p1',
        metric: 'METRIC_DEVICE_CONNECTION',
        value: 6.4,
        threshold: 5,
        severity: 'SEVERITY_WARNING',
        hops: { sentAt: lastFrameAt, ingestedAt: lastFrameAt },
      },
    })
    wait(second)
    expect(tile('Ada')).toHaveTextContent('Warning')
    expect(tile('Ada')).toHaveTextContent('Device disconnected — silent 7 s')
    // The vitals shown are from before the silence.
    expect(within(tile('Ada')).getByText('72 bpm').closest('dl')).toHaveClass('dim')
    const panel = screen.getByRole('complementary', { name: /Active alerts/ })
    expect(panel).toHaveTextContent('Device disconnected — silent 7 s')
    expect(within(panel).getByRole('link', { name: 'Ada' })).toHaveAttribute('href', '/patients/p1')

    socket.receive({
      alertCleared: {
        alertId: 'x1',
        patientId: 'p1',
        metric: 'METRIC_DEVICE_CONNECTION',
        severity: 'SEVERITY_WARNING',
      },
    })
    wait(second)
    expect(tile('Ada')).toHaveTextContent('No signal')
    expect(tile('Ada')).not.toHaveTextContent('Device disconnected')
    expect(panel).toHaveTextContent('No active alerts')
  })

  it('says only that a device disconnected when the alert’s seconds aren’t a number', async () => {
    const { socket } = await live()
    socket.receive({
      alert: {
        alertId: 'x1',
        patientId: 'p1',
        metric: 'METRIC_DEVICE_CONNECTION',
        value: 'NaN',
        threshold: 5,
        severity: 'SEVERITY_WARNING',
      },
    })
    wait(second)
    expect(tile('Ada')).toHaveTextContent('Device disconnected')
    expect(tile('Ada')).not.toHaveTextContent('silent')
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
    expect(screen.getByText(/^Live data interrupted/)).toHaveRole('status')
    wait(30 * second)
    expect(tile('Ada')).toHaveTextContent('Out of date')
    expect(tile('Ada')).toHaveTextContent('72 bpm')
  })

  it('keeps a critical alert through an outage, and clears it only after 60 s back in range', async () => {
    // Every timer is fake here, including the reconnect delay, so this doesn't
    // depend on real time; the page is waited for with flushEffects.
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    })
    const app = renderApp({ path: '/wards/ICU', routes })
    await flushEffects(() => screen.queryByRole('listitem', { name: /^Ada:/ }) !== null)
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
    socket.receive({ subscribed: { patientIds: ['p1'] } })
    wait(second)
    expect(tile('Bo')).toHaveTextContent('Not live')
    expect(tile('Ada')).not.toHaveTextContent('Not live')
  })

  it('treats a patient as live once an event arrives, and never hides an alert', async () => {
    const { socket } = await live()
    socket.receive({ subscribed: { patientIds: [] } }) // a stale snapshot without p1 or p2
    socket.receive(frame('p2', { heartRateBpm: 70 }))
    socket.receive(criticalSpO2)
    wait(second)
    expect(tile('Bo')).toHaveTextContent('Normal')
    expect(tile('Ada')).toHaveTextContent('Critical')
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

  it("closes one ward's feed and opens the next ward's on moving between them", async () => {
    const {
      socket,
      live: feed,
      navigate,
    } = await live({
      routes: {
        ...routes,
        'GET /v1/patients': (request: Request) =>
          json({
            patients:
              new URL(request.url).searchParams.get('ward') === 'W2'
                ? [{ id: 'p9', display_name: 'Di', ward: 'W2', device_ids: [] }]
                : patients.slice(0, 2),
          }),
        'GET /v1/wards/W2/thresholds': () => json({ thresholds: [] }),
        'GET /v1/wards/W2/thresholds/changes': () => json({ changes: [] }),
      },
    })
    navigate('/wards/W2')
    await screen.findByRole('listitem', { name: /^Di:/ })
    await flushEffects(() => feed.socket !== socket) // the next ward's feed
    expect(socket.closedWith).toBe(1000)
    expect(screen.queryByRole('listitem', { name: /^Ada:/ })).not.toBeInTheDocument()
    const next = feed.socket
    expect(next).not.toBe(socket)
    next.open()
    await act(async () => {})
    next.receive({ subscribed: {} })
    expect(next.sent[1]).toEqual({ subscribe: { wards: ['W2'] } })
  })
})

describe('a ward page without live patients', () => {
  it('says a ward with no patients may be misnamed, and opens no live feed', async () => {
    const { live: feed } = renderApp({
      path: '/wards/ICU',
      routes: { ...routes, 'GET /v1/patients': () => json({ patients: [] }) },
    })
    expect(
      await screen.findByText('No patients are on this ward. Check the ward name.'),
    ).toBeInTheDocument()
    await noSocket(feed)
  })

  it('says when the patients don’t load, and loads them again on request', async () => {
    let fail = true
    renderApp({
      path: '/wards/ICU',
      routes: {
        ...routes,
        'GET /v1/patients': (request: Request) =>
          fail
            ? json({ error: 'internal', message: 'x' }, 500)
            : routes['GET /v1/patients'](request),
      },
    })
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load the patients.")
    fail = false
    await userEvent.click(screen.getByRole('button', { name: /Try again/ }))
    expect(await screen.findByRole('listitem', { name: /^Ada:/ })).toBeInTheDocument()
  })

  it('says when the live feed doesn’t accept the ward’s name, and opens none', async () => {
    const long = 'w'.repeat(129)
    const { live: feed } = renderApp({
      path: `/wards/${long}`,
      routes: {
        ...routes,
        'GET /v1/patients': () =>
          json({ patients: [{ id: 'p1', display_name: 'Ada', ward: long, device_ids: [] }] }),
        [`GET /v1/wards/${long}/thresholds`]: () => json({ thresholds: [] }),
        [`GET /v1/wards/${long}/thresholds/changes`]: () => json({ changes: [] }),
      },
    })
    expect(await screen.findByText(/live feed doesn't accept its name/)).toBeInTheDocument()
    expect(tile('Ada')).toHaveTextContent('Not live')
    await noSocket(feed)
  })
})

describe('live patients with no ward', () => {
  async function unassigned(list = patients) {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    const app = renderApp({
      path: '/unassigned',
      routes: { ...routes, 'GET /v1/patients': () => json({ patients: list }) },
    })
    await screen.findByRole('heading', { level: 1, name: 'No ward' })
    const socket = await firstSocket(app.live)
    socket.open()
    await act(async () => {}) // the token
    socket.receive({ subscribed: {} })
    return { ...app, socket }
  }

  it('loads only the patients with no ward, and subscribes to them by ID', async () => {
    const { socket, fetch } = await unassigned([patients[2]])
    expect(socket.sent[1]).toEqual({ subscribe: { patientIds: ['p3'] } })
    const asked = fetch.mock.calls
      .map(([r]) => new URL(r.url))
      .filter((u) => u.pathname === '/v1/patients')
    expect(asked.map((u) => u.search)).toEqual(['?unassigned=true'])
    socket.receive(frame('p3', { heartRateBpm: 72 }))
    wait(second)
    expect(tile('Cy')).toHaveTextContent('Normal')
  })

  it('says when there are more than the live feed covers', async () => {
    const many = Array.from({ length: 501 }, (_, i) => ({
      id: `u${i}`,
      display_name: '',
      ward: null,
      device_ids: [],
    }))
    const { socket } = await unassigned(many)
    expect(
      (socket.sent[1] as { subscribe: { patientIds: string[] } }).subscribe.patientIds,
    ).toHaveLength(500)
    expect(screen.getByText(/at most 500 patients without a ward/)).toBeInTheDocument()
  })

  it('leaves out patients with a ward, from an API that ignores the filter', async () => {
    const { socket } = await unassigned(patients)
    expect(socket.sent[1]).toEqual({ subscribe: { patientIds: ['p3'] } })
    expect(screen.getAllByRole('listitem', { name: /:/ }).map((t) => t.ariaLabel)).toEqual([
      'Cy: Waiting for data',
    ])
  })

  it('says when there are none, and opens no live feed', async () => {
    const { live: feed } = renderApp({
      path: '/unassigned',
      routes: { 'GET /v1/patients': () => json({ patients: [] }) },
    })
    expect(await screen.findByText('No patients')).toBeInTheDocument()
    await noSocket(feed)
  })

  it('says when they don’t load', async () => {
    renderApp({
      path: '/unassigned',
      routes: { 'GET /v1/patients': () => json({ error: 'internal', message: 'x' }, 500) },
    })
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load the patients.")
  })
})
