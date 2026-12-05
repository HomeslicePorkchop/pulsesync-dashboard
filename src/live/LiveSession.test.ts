import { fakeLive } from '../test/fakeLive'
import type { LiveListener } from './LiveSession'
import { LiveSession } from './LiveSession'
import type { LiveStatus } from './LiveFeed'

function listener() {
  const statuses: LiveStatus[] = []
  return {
    statuses,
    onData: vi.fn(),
    onStatus: (status: LiveStatus) => statuses.push(status),
    onSubscribed: vi.fn(),
  } satisfies LiveListener & { statuses: LiveStatus[] }
}

/** A session on fake sockets, with its feed authenticated once a page has registered. */
function setup() {
  const live = fakeLive(async () => 'tok')
  const session = new LiveSession(live.createFeed)
  return {
    live,
    session,
    async connect() {
      await Promise.resolve() // the queued subscribe
      live.socket.open()
      await vi.waitFor(() => expect(live.socket.sent).toHaveLength(1)) // the token
      live.socket.receive({ subscribed: {} })
    },
  }
}

const subscribes = (sent: unknown[]) => sent.filter((m) => 'subscribe' in (m as object))

describe('LiveSession', () => {
  it('connects only once a page needs it, and stays connected until stopped', async () => {
    const t = setup()
    t.session.start()
    expect(t.live.sockets).toHaveLength(0)
    const page = listener()
    const leave = t.session.register({ wards: ['ICU'], patientIds: [] }, page)
    expect(t.live.sockets).toHaveLength(1)
    await t.connect()
    expect(page.statuses).toEqual(['connecting', 'connecting', 'live'])

    leave()
    await Promise.resolve()
    // Subscribed to nothing, but still connected for the next page.
    expect(subscribes(t.live.socket.sent).at(-1)).toEqual({ subscribe: {} })
    const next = listener()
    t.session.register({ wards: [], patientIds: ['p1'] }, next)
    expect(next.statuses).toEqual(['live'])
    expect(t.live.sockets).toHaveLength(1)

    t.session.stop()
    expect(t.live.socket.closedWith).toBe(1000)
    expect(next.statuses.at(-1)).toBe('stopped')
    expect(page.statuses).not.toContain('stopped')
  })

  it('subscribes to all the pages’ subscriptions at once, within the API’s limits', async () => {
    const t = setup()
    t.session.start()
    t.session.register({ wards: ['ICU'], patientIds: ['p1', 'p2'] }, listener())
    t.session.register({ wards: ['ICU', 'HDU'], patientIds: ['p2', 'p3'] }, listener())
    await t.connect()
    expect(subscribes(t.live.socket.sent)).toEqual([
      { subscribe: { wards: ['ICU', 'HDU'], patientIds: ['p1', 'p2', 'p3'] } },
    ])

    const many = Array.from({ length: 600 }, (_, i) => `q${i}`)
    t.session.register({ wards: [], patientIds: many }, listener())
    await Promise.resolve()
    const last = subscribes(t.live.socket.sent).at(-1) as { subscribe: { patientIds: string[] } }
    expect(last.subscribe.patientIds).toHaveLength(500)
    expect(last.subscribe.patientIds.slice(0, 3)).toEqual(['p1', 'p2', 'p3'])
  })

  it('sends each reply to the pages its subscription was for, still there, and events to all', async () => {
    const t = setup()
    t.session.start()
    const ward = listener()
    const leaveWard = t.session.register({ wards: ['ICU'], patientIds: [] }, ward)
    await t.connect()
    const patient = listener()
    t.session.register({ wards: [], patientIds: ['p9'] }, patient)
    leaveWard()
    await Promise.resolve()

    // The reply to the ward's subscribe: the ward page has left, and the patient's isn't in it.
    t.live.socket.receive({ subscribed: { patientIds: ['p1'] } })
    expect(ward.onSubscribed).not.toHaveBeenCalled()
    expect(patient.onSubscribed).not.toHaveBeenCalled()
    t.live.socket.receive({ subscribed: { patientIds: ['p9'] } })
    expect(patient.onSubscribed).toHaveBeenCalledWith(['p9'], [])

    t.live.socket.receive({ telemetry: { patientId: 'p9', deviceId: 'd9' } })
    expect(patient.onData).toHaveBeenCalledTimes(1)
    expect(ward.onData).not.toHaveBeenCalled()
  })

  it('sends a reply to every page its subscription was for', async () => {
    const t = setup()
    t.session.start()
    const ward = listener()
    t.session.register({ wards: ['ICU'], patientIds: [] }, ward)
    await t.connect()
    const patient = listener()
    t.session.register({ wards: [], patientIds: ['p9'] }, patient)
    await Promise.resolve()
    t.live.socket.receive({ subscribed: { patientIds: ['p1'] } })
    t.live.socket.receive({ subscribed: { patientIds: ['p1', 'p9'] } })
    expect(ward.onSubscribed.mock.calls).toEqual([
      [['p1'], []],
      [['p1', 'p9'], []],
    ])
    expect(patient.onSubscribed.mock.calls).toEqual([[['p1', 'p9'], []]])
  })

  it('sends events to every page once its subscription is answered, not before', async () => {
    const t = setup()
    const ward = listener()
    // As React mounts them: the page registers before the provider starts the session.
    t.session.register({ wards: ['ICU'], patientIds: [] }, ward)
    expect(t.live.sockets).toHaveLength(0)
    t.session.start()
    await t.connect()
    t.live.socket.receive({ subscribed: { patientIds: ['p1'] } })
    const patient = listener()
    t.session.register({ wards: [], patientIds: ['p9'] }, patient)
    await Promise.resolve()

    // Sent for the ward's subscription, before the server took the new one.
    t.live.socket.receive({ telemetry: { patientId: 'p1', deviceId: 'd1' } })
    expect(ward.onData).toHaveBeenCalledTimes(1)
    expect(patient.onData).not.toHaveBeenCalled()
    t.live.socket.receive({ subscribed: { patientIds: ['p1', 'p9'] } })
    t.live.socket.receive({ telemetry: { patientId: 'p9', deviceId: 'd9' } })
    expect(ward.onData).toHaveBeenCalledTimes(2)
    expect(patient.onData).toHaveBeenCalledTimes(1)
  })

  it('sends the reply after a reconnect to every page', async () => {
    vi.useFakeTimers()
    try {
      const t = setup()
      t.session.start()
      const ward = listener()
      const patient = listener()
      t.session.register({ wards: ['ICU'], patientIds: [] }, ward)
      t.session.register({ wards: [], patientIds: ['p9'] }, patient)
      await t.connect()
      t.live.socket.receive({ subscribed: { patientIds: ['p1', 'p9'] } })
      t.live.socket.serverClose(1011)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(t.live.sockets).toHaveLength(2)
      await t.connect()
      expect(subscribes(t.live.socket.sent)).toEqual([
        { subscribe: { wards: ['ICU'], patientIds: ['p9'] } },
      ])
      t.live.socket.receive({ subscribed: { patientIds: ['p1', 'p9'], openAlerts: [] } })
      expect(ward.onSubscribed).toHaveBeenCalledTimes(2)
      expect(patient.onSubscribed).toHaveBeenCalledTimes(2)
      expect(ward.statuses.at(-1)).toBe('live')
    } finally {
      vi.useRealTimers()
    }
  })

  it('sends one subscribe a second for a burst of page changes, and each reply to its pages', async () => {
    vi.useFakeTimers()
    try {
      const live = fakeLive(async () => 'tok', { subscribeIntervalMs: 1_000 })
      const session = new LiveSession(live.createFeed)
      session.start()
      const first = listener()
      let leave = session.register({ wards: ['W0'], patientIds: [] }, first)
      await Promise.resolve()
      live.socket.open()
      await vi.advanceTimersByTimeAsync(0)
      live.socket.receive({ subscribed: {} })
      const pages = [first]
      for (let i = 1; i <= 5; i++) {
        await vi.advanceTimersByTimeAsync(100)
        leave()
        const page = listener()
        pages.push(page)
        leave = session.register({ wards: [`W${i}`], patientIds: [] }, page)
      }
      await vi.advanceTimersByTimeAsync(0)
      expect(subscribes(live.socket.sent)).toEqual([{ subscribe: { wards: ['W0'] } }])
      await vi.advanceTimersByTimeAsync(500)
      expect(subscribes(live.socket.sent)).toEqual([
        { subscribe: { wards: ['W0'] } },
        { subscribe: { wards: ['W5'] } },
      ])
      live.socket.receive({ subscribed: { patientIds: ['p0'] } })
      live.socket.receive({ subscribed: { patientIds: ['p5'] } })
      // The pages left meanwhile hear nothing; the last one hears its own reply.
      expect(pages.slice(0, 5).map((p) => p.onSubscribed.mock.calls.length)).toEqual([
        0, 0, 0, 0, 0,
      ])
      expect(pages[5].onSubscribed.mock.calls).toEqual([[['p5'], []]])
    } finally {
      vi.useRealTimers()
    }
  })

  it('tries again for the pages open now when the API rejects a subscription they replaced', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const live = fakeLive(async () => 'tok', { subscribeIntervalMs: 1_000 })
      const session = new LiveSession(live.createFeed)
      session.start()
      const leave = session.register({ wards: ['X'], patientIds: [] }, listener())
      await Promise.resolve()
      live.socket.open()
      await vi.advanceTimersByTimeAsync(0)
      live.socket.receive({ subscribed: {} })
      await vi.advanceTimersByTimeAsync(300)
      leave()
      const next = listener()
      session.register({ wards: ['Y'], patientIds: [] }, next)
      await vi.advanceTimersByTimeAsync(200)
      // X is rejected while Y waits to be sent: Y is tried on a new connection.
      live.socket.serverClose(4400)
      expect(next.statuses).toEqual(['live', 'rejected', 'connecting'])
      expect(live.sockets).toHaveLength(2)
      live.socket.open()
      await vi.advanceTimersByTimeAsync(0)
      live.socket.receive({ subscribed: {} })
      expect(subscribes(live.socket.sent)).toEqual([{ subscribe: { wards: ['Y'] } }])
      // Y rejected in turn: not again.
      live.socket.serverClose(4400)
      expect(live.sockets).toHaveLength(2)
      expect(next.statuses.at(-1)).toBe('rejected')
    } finally {
      vi.useRealTimers()
    }
  })

  it('tries again for another subscription after the API rejected one, but not the same, nor after a 4403', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const t = setup()
    t.session.start()
    const first = listener()
    const leave = t.session.register({ wards: ['ICU'], patientIds: [] }, first)
    await t.connect()
    t.live.socket.serverClose(4400)
    expect(first.statuses.at(-1)).toBe('rejected')
    // Leaving it, then, once the next page has loaded, the same page again:
    // nothing, then the same subscription, which would be rejected again.
    leave()
    await Promise.resolve()
    expect(t.live.sockets).toHaveLength(1)
    const again = t.session.register({ wards: ['ICU'], patientIds: [] }, listener())
    await Promise.resolve()
    expect(t.live.sockets).toHaveLength(1)
    again()
    await Promise.resolve()
    const next = listener()
    t.session.register({ wards: ['HDU'], patientIds: [] }, next)
    await Promise.resolve()
    expect(t.live.sockets).toHaveLength(2)
    expect(next.statuses).toEqual(['rejected', 'connecting'])

    await t.connect()
    t.live.socket.serverClose(4403)
    t.session.register({ wards: ['W3'], patientIds: [] }, listener())
    await Promise.resolve()
    expect(t.live.sockets).toHaveLength(2)
  })
})
