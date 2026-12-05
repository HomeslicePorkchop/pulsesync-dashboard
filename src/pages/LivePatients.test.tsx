import { act, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { PagingError } from '../api/client'
import { maxPatientPages } from '../api/patients'
import { emptyHistoryRoutes, flushEffects, json, noSocket, renderApp } from '../test/helpers'

const second = 1000
const patients = [
  { id: 'p1', display_name: 'Ada', ward: 'ICU', device_ids: ['d1'] },
  { id: 'p2', display_name: 'Bo', ward: 'ICU', device_ids: ['d2'] },
  { id: 'p3', display_name: 'Cy', ward: null, device_ids: ['d3'] },
]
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

/** Renders a ward's page with a fake clock and completes the live feed's handshake and subscribe. */
async function live(options: Parameters<typeof renderApp>[0] = {}) {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
  const app = renderApp({ path: '/wards/ICU', routes, ...options })
  await screen.findByRole('listitem', { name: /^Ada:/ })
  const socket = await firstSocket(app.live)
  socket.open()
  await act(async () => {}) // the token
  socket.receive({ subscribed: {} })
  // The reply to the subscribe, which the API sends before any event for it.
  socket.receive({ subscribed: { patientIds: patients.map((p) => p.id) } })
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
const clearedSpO2 = {
  alertCleared: {
    alertId: 'a1',
    patientId: 'p1',
    metric: 'METRIC_SPO2',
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

    // Back in range: the alert stays until the server closes its condition.
    for (let i = 0; i < 90; i++) {
      socket.receive(frame('p1', { spo2Percent: 97 }))
      wait(second)
    }
    expect(tile('Ada')).toHaveTextContent('Critical')
    socket.receive(clearedSpO2)
    wait(second)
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

    // The device is back: the detector says so, and clears the alert.
    socket.receive({
      deviceStatus: {
        deviceId: 'd1',
        state: 'DEVICE_STATE_ONLINE',
        lastSeenAt: new Date().toISOString(),
      },
    })
    socket.receive({
      alertCleared: {
        alertId: 'x1',
        patientId: 'p1',
        metric: 'METRIC_DEVICE_CONNECTION',
        severity: 'SEVERITY_WARNING',
      },
    })
    wait(second)
    expect(tile('Ada')).toHaveTextContent('Normal')
    expect(tile('Ada')).not.toHaveTextContent('Device disconnected')
    expect(panel).toHaveTextContent('No active alerts')
  })

  it('keeps showing a cleared disconnect while another of the patient’s devices is silent', async () => {
    const { socket } = await live({
      routes: {
        ...routes,
        'GET /v1/patients': () =>
          json({ patients: [{ ...patients[0], device_ids: ['d1', 'd4'] }, patients[1]] }),
      },
    })
    const silentSince = new Date().toISOString()
    // d4 went silent, then d1, whose alert replaces d4's; then d1 is back.
    for (const deviceId of ['d4', 'd1']) {
      socket.receive({
        deviceStatus: { deviceId, state: 'DEVICE_STATE_DISCONNECTED', lastSeenAt: silentSince },
      })
    }
    socket.receive({
      alert: {
        alertId: 'x1',
        patientId: 'p1',
        metric: 'METRIC_DEVICE_CONNECTION',
        value: 6,
        threshold: 5,
        severity: 'SEVERITY_WARNING',
      },
    })
    wait(6 * second)
    socket.receive(frame('p1', { heartRateBpm: 72 }))
    socket.receive({
      alertCleared: {
        alertId: 'x1',
        patientId: 'p1',
        metric: 'METRIC_DEVICE_CONNECTION',
        severity: 'SEVERITY_WARNING',
      },
    })
    wait(second)
    expect(tile('Ada')).toHaveTextContent('Warning')
    expect(tile('Ada')).toHaveTextContent('Device disconnected')
    // The seconds would be d1's, not d4's.
    expect(tile('Ada')).not.toHaveTextContent('silent')
    const panel = screen.getByRole('complementary', { name: /Active alerts/ })
    expect(panel).toHaveTextContent('Device disconnected')

    socket.receive({
      telemetry: { patientId: 'p1', deviceId: 'd4', ingestedAt: new Date().toISOString() },
    })
    wait(second)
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

  it('says when live data is paused over the account’s limits (4429)', async () => {
    const { socket } = await live()
    socket.serverClose(4429)
    expect(
      screen.getByText(/^Live data paused: this account is over PulseSync's live-data limits/),
    ).toHaveRole('status')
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

  it('keeps alerts through an outage, then takes the reconnect’s open alerts', async () => {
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
    socket.receive({ subscribed: { patientIds: ['p1', 'p2'] } })
    socket.receive(frame('p1', { spo2Percent: 82 }))
    socket.receive(criticalSpO2)
    socket.serverClose(1006)
    wait(3 * 60 * second) // a long outage, in which SpO2's condition closed and Bo's opened
    expect(tile('Ada')).toHaveTextContent('Critical')
    expect(feed.sockets).toHaveLength(2)
    const next = feed.socket
    next.open()
    await act(async () => {})
    next.receive({ subscribed: {} })
    next.receive({
      subscribed: {
        patientIds: ['p1', 'p2'],
        openAlerts: [{ ...criticalSpO2.alert, alertId: 'b1', patientId: 'p2' }],
      },
    })
    wait(second)
    expect(tile('Ada')).toHaveTextContent('Normal')
    expect(tile('Bo')).toHaveTextContent('Critical')
  })

  it('marks a patient who left the ward while the feed was down as not live, without their alerts', async () => {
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
    socket.receive({ subscribed: { patientIds: ['p1', 'p2'] } })
    socket.receive(frame('p1', { spo2Percent: 82 }))
    socket.receive(criticalSpO2)
    socket.serverClose(1006)
    wait(3 * 60 * second) // Ada moves to another ward meanwhile
    const next = feed.socket
    next.open()
    await act(async () => {})
    next.receive({ subscribed: {} })
    next.receive({ subscribed: { patientIds: ['p2'] } })
    wait(second)
    expect(tile('Ada')).toHaveTextContent('Not live')
    const panel = screen.getByRole('complementary', { name: /Active alerts/ })
    expect(panel).toHaveTextContent('No active alerts')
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

  it('shows alerts already open when the page subscribes, aged from when they were raised', async () => {
    const { socket } = await live()
    const raised = new Date(Date.now() - 3 * 60 * second).toISOString()
    socket.receive({
      subscribed: {
        patientIds: ['p1', 'p2'],
        openAlerts: [
          { ...criticalSpO2.alert, hops: { detectedAt: raised } },
          {
            alertId: 'x1',
            patientId: 'p2',
            metric: 'METRIC_DEVICE_CONNECTION',
            value: 6,
            threshold: 5,
            severity: 'SEVERITY_WARNING',
            hops: { detectedAt: raised },
          },
        ],
      },
    })
    wait(second)
    expect(tile('Ada')).toHaveTextContent('Critical')
    expect(tile('Bo')).toHaveTextContent('Device disconnected — silent 187 s')
    const panel = screen.getByRole('complementary', { name: /Active alerts/ })
    expect(panel).toHaveTextContent('SpO₂ 82 % (below 90 %)')
    expect(panel).toHaveTextContent('3 min ago')
    expect(panel).not.toHaveTextContent('can take up to 5 minutes')
  })

  it('keeps one connection open under StrictMode', async () => {
    const { live: feed } = await live()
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

  it('moves the live connection from one ward to the next', async () => {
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
    await flushEffects(() => socket.sent.length > 3) // the next ward's subscribe
    expect(screen.queryByRole('listitem', { name: /^Ada:/ })).not.toBeInTheDocument()
    expect(feed.sockets).toEqual([socket])
    expect(socket.closedWith).toBeNull()
    expect(socket.sent.slice(1)).toEqual([
      { subscribe: { wards: ['ICU'] } },
      // Nothing, while the next ward's patients load.
      { subscribe: {} },
      { subscribe: { wards: ['W2'] } },
    ])
  })

  it('lists the alert of a patient who joined the ward after the page loaded', async () => {
    const { socket } = await live()
    socket.receive({ alert: { ...criticalSpO2.alert, alertId: 'n1', patientId: 'p7' } })
    wait(second)
    const panel = screen.getByRole('complementary', { name: /Active alerts/ })
    expect(within(panel).getByRole('link', { name: 'p7' })).toHaveAttribute('href', '/patients/p7')
  })

  it('keeps one live connection from a ward to a patient and back, with the ward’s alerts', async () => {
    const {
      socket,
      live: feed,
      navigate,
    } = await live({
      routes: {
        ...routes,
        'GET /v1/patients/p1': () => json(patients[0]),
        ...emptyHistoryRoutes('p1', 'ICU'),
      },
    })
    socket.receive({ subscribed: { patientIds: ['p1', 'p2'] } })

    navigate('/patients/p1')
    // The history section, loaded lazily, on the connection already live.
    expect(await screen.findByText(/Updating live\./)).toBeInTheDocument()
    const subscribedTo = (subscribe: object) => () =>
      JSON.stringify(socket.sent.at(-1)) === JSON.stringify({ subscribe })
    await flushEffects(subscribedTo({ patientIds: ['p1'] }))
    expect(socket.sent.at(-1)).toEqual({ subscribe: { patientIds: ['p1'] } })
    // The server answers each subscribe in turn: the empty one between the pages, then the patient's.
    socket.receive({ subscribed: {} })
    socket.receive({ subscribed: { patientIds: ['p1'] } })

    navigate('/wards/ICU')
    await screen.findByRole('listitem', { name: /^Ada:/ })
    await flushEffects(subscribedTo({ wards: ['ICU'] }))
    expect(socket.sent.at(-1)).toEqual({ subscribe: { wards: ['ICU'] } })
    // An answer to an earlier subscribe isn't the ward's, though its alerts would be.
    socket.receive({ subscribed: { openAlerts: [criticalSpO2.alert] } })
    wait(1_000)
    expect(tile('Ada')).not.toHaveTextContent('Critical')
    // The alert open meanwhile shows as soon as the ward's reply comes, and later ones as they come.
    socket.receive({ subscribed: { patientIds: ['p1', 'p2'], openAlerts: [criticalSpO2.alert] } })
    wait(1_000)
    expect(tile('Ada')).toHaveTextContent('Critical')
    expect(tile('Bo')).not.toHaveTextContent('Critical')
    socket.receive({ alert: { ...criticalSpO2.alert, alertId: 'a2', patientId: 'p2' } })
    wait(1_000)
    expect(tile('Bo')).toHaveTextContent('Critical')
    expect(feed.sockets).toEqual([socket])
    expect(socket.closedWith).toBeNull()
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
    socket.receive({ subscribed: { patientIds: ['p3'] } })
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

describe('patients over several pages', () => {
  // Pages in the server's order, which isn't JS string order ('b' > 'B').
  const pages = [
    [
      { id: 'b', display_name: 'Bea', ward: 'ICU', device_ids: [] },
      { id: 'B', display_name: 'Ben', ward: 'ICU', device_ids: [] },
    ],
    [{ id: 'c', display_name: 'Cal', ward: 'ICU', device_ids: [] }],
    [{ id: 'C', display_name: 'Cat', ward: 'ICU', device_ids: [] }],
  ]
  const names = ['Bea', 'Ben', 'Cal', 'Cat']
  /** Answers page n+1 to `after=page-n`, with `next` null on the last. */
  function paged(ward: string | null) {
    return (request: Request) => {
      const after = new URL(request.url).searchParams.get('after')
      const n = after === null ? 0 : Number(after.replace('page-', '')) + 1
      return json({
        patients: pages[n].map((p) => ({ ...p, ward })),
        next: n < pages.length - 1 ? `page-${n}` : null,
      })
    }
  }
  function asked(fetch: ReturnType<typeof renderApp>['fetch']) {
    return fetch.mock.calls
      .map(([r]) => new URL(r.url))
      .filter((u) => u.pathname === '/v1/patients')
      .map((u) => u.search)
  }
  function shown() {
    return screen.getAllByRole('listitem', { name: /:/ }).map((t) => t.ariaLabel!.split(':')[0])
  }

  it('shows every page of a ward, once each, in the server’s order', async () => {
    const { fetch } = renderApp({
      path: '/wards/ICU',
      routes: { ...routes, 'GET /v1/patients': paged('ICU') },
    })
    await screen.findByRole('listitem', { name: /^Cat:/ })
    expect(shown()).toEqual(names)
    // Nothing more once `next` is null.
    await flushEffects(() => false)
    expect(asked(fetch)).toEqual(['?ward=ICU', '?ward=ICU&after=page-0', '?ward=ICU&after=page-1'])
  })

  it('shows every page of patients with no ward, once each, in the server’s order', async () => {
    const { fetch } = renderApp({
      path: '/unassigned',
      routes: { 'GET /v1/patients': paged(null) },
    })
    await screen.findByRole('listitem', { name: /^Cat:/ })
    expect(shown()).toEqual(names)
    await flushEffects(() => false)
    expect(asked(fetch)).toEqual([
      '?unassigned=true',
      '?unassigned=true&after=page-0',
      '?unassigned=true&after=page-1',
    ])
  })

  it('makes one request when the first page is the last', async () => {
    const { fetch } = renderApp({
      path: '/unassigned',
      routes: {
        'GET /v1/patients': () => json({ patients: [{ ...pages[2][0], ward: null }], next: null }),
      },
    })
    await screen.findByRole('listitem', { name: /^Cat:/ })
    await flushEffects(() => false)
    expect(asked(fetch)).toEqual(['?unassigned=true'])
  })

  /**
   * Renders the ward page with `next(after)` as each page's `next`, and waits
   * for its error. Past the cap the fake server fails instead, so a page that
   * would go on forever fails the test rather than hanging it: the replies come
   * as microtasks, which the test's timeout can't interrupt.
   */
  async function endless(next: (after: string | null) => string) {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    let served = 0
    const app = renderApp({
      path: '/wards/ICU',
      routes: {
        ...routes,
        'GET /v1/patients': (request: Request) =>
          ++served > maxPatientPages
            ? json({ error: 'internal', message: 'paged too far' }, 500)
            : json({
                patients: pages[0],
                next: next(new URL(request.url).searchParams.get('after')),
              }),
      },
    })
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't load the patients. The server's list never came to an end",
    )
    expect(consoleError).toHaveBeenCalledWith(expect.any(PagingError))
    // The cursor, which may hold a patient's ID, stays out of the error.
    const error = consoleError.mock.calls.flat().find((e) => e instanceof PagingError)
    expect(String(error)).not.toContain('cursor-')
    return app
  }

  it('stops with an error, not forever, when the cursor doesn’t move on', async () => {
    const { fetch } = await endless(() => 'cursor-same')
    expect(asked(fetch)).toEqual(['?ward=ICU', '?ward=ICU&after=cursor-same'])
  })

  it('stops with an error when the cursors go round in a loop', async () => {
    const { fetch } = await endless((after) => (after === 'cursor-a' ? 'cursor-b' : 'cursor-a'))
    expect(asked(fetch)).toEqual([
      '?ward=ICU',
      '?ward=ICU&after=cursor-a',
      '?ward=ICU&after=cursor-b',
    ])
  })

  it(`stops with an error after ${maxPatientPages} pages`, async () => {
    const { fetch } = await endless((after) => `cursor-${Number(after?.slice(7) ?? 0) + 1}`)
    expect(asked(fetch)).toHaveLength(maxPatientPages)
  })

  it('asks for no more pages once the user leaves the page', async () => {
    let answer = () => {}
    const { fetch, navigate } = renderApp({
      path: '/wards/ICU',
      routes: {
        ...routes,
        'GET /v1/patients': (request: Request) => {
          const reply = paged('ICU')(request)
          if (!new URL(request.url).searchParams.has('after')) return reply
          return new Promise<Response>((resolve) => (answer = () => resolve(reply)))
        },
      },
    })
    await flushEffects(() => asked(fetch).length === 2)
    expect(asked(fetch)).toEqual(['?ward=ICU', '?ward=ICU&after=page-0'])
    await navigate('/settings')
    await act(async () => answer())
    await flushEffects(() => false)
    expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument()
    expect(asked(fetch)).toEqual(['?ward=ICU', '?ward=ICU&after=page-0'])
  })
})
