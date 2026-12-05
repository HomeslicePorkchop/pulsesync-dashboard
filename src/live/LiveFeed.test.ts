import { FakeSocket } from '../test/fakeLive'
import { fitSubscription, LiveFeed, liveUrl, tokenTimes, type LiveStatus } from './LiveFeed'

const minute = 60_000

/** A JWT with this payload; only the payload matters to the client. */
function jwt(payload: object): string {
  const b64 = btoa(JSON.stringify(payload))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
  return `e30.${b64}.sig`
}

function setup(token: string | null | (() => Promise<string | null>) = 'tok') {
  const sockets: FakeSocket[] = []
  const statuses: LiveStatus[] = []
  const onData = vi.fn()
  const onSubscribed = vi.fn()
  const getToken = vi.fn<(forceRefresh?: boolean) => Promise<string | null>>(
    typeof token === 'function' ? token : async () => token,
  )
  const feed = new LiveFeed({
    url: 'ws://api.test/v1/live',
    getToken,
    onData,
    onSubscribed,
    onStatus: (s) => statuses.push(s),
    createSocket: (url) => {
      const s = new FakeSocket(url)
      sockets.push(s)
      return s
    },
    random: () => 0.5,
  })
  const last = () => sockets[sockets.length - 1]
  return { feed, sockets, statuses, onData, onSubscribed, getToken, last }
}

/** Opens the latest socket and completes the auth handshake. */
async function connect(t: ReturnType<typeof setup>) {
  t.last().open()
  await vi.advanceTimersByTimeAsync(0) // getToken resolves
  t.last().receive({ subscribed: {} })
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('LiveFeed', () => {
  it('authenticates first, then subscribes once the server acknowledges', async () => {
    const t = setup()
    const subscription = { wards: ['ICU'], patientIds: ['p9'] }
    t.feed.subscribe(subscription)
    t.feed.start()
    expect(t.statuses).toEqual(['connecting'])
    t.last().open()
    await vi.advanceTimersByTimeAsync(0)
    expect(t.last().sent).toEqual([{ auth: { token: 'tok' } }])
    t.last().receive({ subscribed: {} })
    expect(t.last().sent[1]).toEqual({ subscribe: { wards: ['ICU'], patientIds: ['p9'] } })
    expect(t.statuses).toEqual(['connecting', 'live'])
    t.last().receive({
      subscribed: {
        patientIds: ['p1', 'p9'],
        openAlerts: [{ alertId: 'a1', patientId: 'p1', metric: 'METRIC_SPO2', value: 85 }],
      },
    })
    expect(t.onSubscribed).toHaveBeenCalledWith(
      ['p1', 'p9'],
      [expect.objectContaining({ alertId: 'a1', patientId: 'p1', value: 85 })],
      subscription,
    )
    // The very subscription it answers, for the caller to tell replies apart.
    expect(t.onSubscribed.mock.calls[0][2]).toBe(subscription)
  })

  it('says which subscription each reply answers, a re-auth too, while newer ones are on their way', async () => {
    const iat = Date.now() / 1000
    const t = setup(jwt({ iat, exp: iat + 3600 }))
    const first = { wards: ['ICU'], patientIds: [] }
    t.feed.subscribe(first)
    t.feed.start()
    await connect(t)
    const second = { wards: ['ICU', 'HDU'], patientIds: [] }
    t.feed.subscribe(second)
    await vi.advanceTimersByTimeAsync(55 * minute) // a re-auth, after the second
    const third = { wards: ['HDU'], patientIds: [] }
    t.feed.subscribe(third)
    for (let i = 0; i < 4; i++) t.last().receive({ subscribed: { patientIds: [] } })
    expect(t.onSubscribed.mock.calls.map((c) => c[2])).toEqual([first, second, second, third])
    expect(t.onSubscribed.mock.calls[1][2]).toBe(second)

    // A new connection starts afresh.
    t.last().serverClose(1011)
    await vi.advanceTimersByTimeAsync(minute)
    await connect(t)
    t.last().receive({ subscribed: { patientIds: [] } })
    expect(t.onSubscribed.mock.calls[4][2]).toBe(third)
  })

  it('passes on telemetry, alerts and device status, and ignores what it can’t read', async () => {
    const t = setup()
    t.feed.start()
    await connect(t)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    t.last().receive({ telemetry: { patientId: 'p1', heartRateBpm: 72 } })
    t.last().receive({ alert: { alertId: 'a1', patientId: 'p1' } })
    t.last().receive({ deviceStatus: { deviceId: 'd1', state: 'DEVICE_STATE_DISCONNECTED' } })
    t.last().receive({ somethingNew: {} })
    t.last().receive({ telemetry: { heartRateBpm: 'fast' } })
    expect(t.onData.mock.calls.map(([d]) => d.case)).toEqual(['telemetry', 'alert', 'deviceStatus'])
  })

  it('still delivers an event that has fields this client doesn’t know yet', async () => {
    const t = setup()
    t.feed.start()
    await connect(t)
    t.last().receive({ telemetry: { patientId: 'p1', heartRateBpm: 72, respiratoryRate: 16 } })
    expect(t.onData).toHaveBeenCalledTimes(1)
    expect(t.onData.mock.calls[0][0].value.heartRateBpm).toBe(72)
  })

  it('sends a new subscription straight away when connected', async () => {
    const t = setup()
    t.feed.start()
    await connect(t)
    await vi.advanceTimersByTimeAsync(1_000) // since the subscribe after auth
    t.feed.subscribe({ wards: ['Ward B'], patientIds: [] })
    // Protojson leaves out empty lists; the server reads them as empty.
    expect(t.last().sent.at(-1)).toEqual({ subscribe: { wards: ['Ward B'] } })
  })

  it('sends at most one subscribe a second, the latest, however fast pages change', async () => {
    const t = setup()
    const first = { wards: ['ICU'], patientIds: [] }
    t.feed.subscribe(first)
    t.feed.start()
    await connect(t)
    const later = Array.from({ length: 6 }, (_, i) => ({ wards: [`W${i}`], patientIds: [] }))
    for (const subscription of later.slice(0, 3)) {
      await vi.advanceTimersByTimeAsync(100)
      t.feed.subscribe(subscription)
    }
    const subscribes = () => t.last().sent.filter((m) => 'subscribe' in (m as object))
    expect(subscribes()).toEqual([{ subscribe: { wards: ['ICU'] } }])
    await vi.advanceTimersByTimeAsync(699)
    expect(subscribes()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1) // a second after the first
    expect(subscribes()).toEqual([
      { subscribe: { wards: ['ICU'] } },
      { subscribe: { wards: ['W2'] } },
    ])
    for (const subscription of later.slice(3)) {
      await vi.advanceTimersByTimeAsync(300)
      t.feed.subscribe(subscription)
    }
    await vi.advanceTimersByTimeAsync(100)
    expect(
      subscribes().map((m) => (m as { subscribe: { wards: string[] } }).subscribe.wards),
    ).toEqual([['ICU'], ['W2'], ['W5']])
    // Each reply goes with a subscription that was sent, not one coalesced away.
    for (let i = 0; i < 3; i++) t.last().receive({ subscribed: {} })
    expect(t.onSubscribed.mock.calls.map((c) => c[2])).toEqual([first, later[2], later[5]])

    // A subscribe still waiting when the connection drops isn't sent on it,
    // and the next connection subscribes at once, to the latest.
    t.feed.subscribe(first)
    const dropped = t.last()
    dropped.serverClose(1006)
    await vi.advanceTimersByTimeAsync(minute)
    expect(dropped.sent).toHaveLength(4) // the auth and three subscribes
    await connect(t)
    expect(t.last().sent).toEqual([{ auth: { token: 'tok' } }, { subscribe: { wards: ['ICU'] } }])
  })

  it('doesn’t hold a page change back when the clock steps back', async () => {
    const t = setup()
    t.feed.start()
    await connect(t)
    vi.setSystemTime(Date.now() - 60 * minute) // e.g. a wrong workstation clock corrected
    await vi.advanceTimersByTimeAsync(500)
    t.feed.subscribe({ wards: ['ICU'], patientIds: [] })
    await vi.advanceTimersByTimeAsync(500)
    expect(t.last().sent.at(-1)).toEqual({ subscribe: { wards: ['ICU'] } })
  })

  it('pairs a refreshed token’s reply with the subscription sent, not one still waiting', async () => {
    const iat = Date.now() / 1000
    const t = setup(jwt({ iat, exp: iat + 3600 }))
    const first = { wards: ['ICU'], patientIds: [] }
    t.feed.subscribe(first)
    t.feed.start()
    await connect(t)
    await vi.advanceTimersByTimeAsync(55 * minute - 500) // half a second before the refresh
    const second = { wards: ['HDU'], patientIds: [] }
    t.feed.subscribe(second) // sent straight away: the last subscribe was long ago
    const third = { wards: ['CCU'], patientIds: [] }
    t.feed.subscribe(third) // waits until a second after the second
    await vi.advanceTimersByTimeAsync(500) // the refresh, while the third waits
    expect(t.last().sent.at(-1)).toEqual({ auth: { token: expect.any(String) } })
    await vi.advanceTimersByTimeAsync(500)
    expect(t.last().sent.at(-1)).toEqual({ subscribe: { wards: ['CCU'] } })
    for (let i = 0; i < 4; i++) t.last().receive({ subscribed: {} })
    expect(t.onSubscribed.mock.calls.map((c) => c[2])).toEqual([first, second, second, third])
  })

  it('sends nothing after stop, even a subscribe that was waiting', async () => {
    const t = setup()
    t.feed.start()
    await connect(t)
    t.feed.subscribe({ wards: ['ICU'], patientIds: [] })
    const socket = t.last()
    t.feed.stop()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(socket.sent).toHaveLength(2) // the auth and the first subscribe
  })

  it('collects a reply split into parts, with telemetry between them, into one', async () => {
    const t = setup()
    const first = { wards: ['ICU'], patientIds: [] }
    t.feed.subscribe(first)
    t.feed.start()
    await connect(t)
    await vi.advanceTimersByTimeAsync(1_000)
    const second = { wards: ['HDU'], patientIds: [] }
    t.feed.subscribe(second)

    const alert = (id: string, patientId: string) => ({ alertId: id, patientId, value: 85 })
    t.last().receive({
      subscribed: { patientIds: ['p1', 'p2'], openAlerts: [alert('a1', 'p1')], more: true },
    })
    t.last().receive({ telemetry: { patientId: 'p1', heartRateBpm: 72 } })
    t.last().receive({
      subscribed: { patientIds: ['p3'], openAlerts: [alert('a2', 'p2')], more: true },
    })
    t.last().receive({ deviceStatus: { deviceId: 'd1', state: 'DEVICE_STATE_ONLINE' } })
    expect(t.onSubscribed).not.toHaveBeenCalled()
    t.last().receive({ subscribed: { openAlerts: [alert('a3', 'p3')] } })
    expect(t.onSubscribed).toHaveBeenCalledTimes(1)
    expect(t.onSubscribed).toHaveBeenCalledWith(
      ['p1', 'p2', 'p3'],
      ['a1', 'a2', 'a3'].map((alertId) => expect.objectContaining({ alertId })),
      first,
    )
    expect(t.onData.mock.calls.map(([d]) => d.case)).toEqual(['telemetry', 'deviceStatus'])

    // The next reply, whole, answers the next request.
    t.last().receive({ subscribed: { patientIds: ['p8'] } })
    expect(t.onSubscribed).toHaveBeenCalledTimes(2)
    expect(t.onSubscribed).toHaveBeenLastCalledWith(['p8'], [], second)
  })

  it('is authenticated once the first auth’s reply has come in full', async () => {
    const t = setup()
    const subscription = { wards: ['ICU'], patientIds: [] }
    t.feed.subscribe(subscription)
    t.feed.start()
    t.last().open()
    await vi.advanceTimersByTimeAsync(0)
    t.last().receive({ subscribed: { patientIds: ['p1'], more: true } })
    t.last().receive({ telemetry: { patientId: 'p1', heartRateBpm: 72 } })
    t.last().receive({ subscribed: { patientIds: ['p2'], more: true } })
    expect(t.statuses).toEqual(['connecting'])
    expect(t.last().sent).toEqual([{ auth: { token: 'tok' } }])
    t.last().receive({ subscribed: { patientIds: ['p3'] } })
    expect(t.statuses).toEqual(['connecting', 'live'])
    expect(t.last().sent[1]).toEqual({ subscribe: { wards: ['ICU'] } })
    expect(t.onData).toHaveBeenCalledTimes(1)
    // Its reply is the subscribe's, not a leftover of the auth's.
    t.last().receive({ subscribed: { patientIds: ['p9'] } })
    expect(t.onSubscribed.mock.calls).toEqual([[['p9'], [], subscription]])
  })

  it('collects a refreshed token’s reply in parts, and starts afresh on a new connection', async () => {
    const iat = Date.now() / 1000
    const t = setup(jwt({ iat, exp: iat + 3600 }))
    const subscription = { wards: ['ICU'], patientIds: [] }
    t.feed.subscribe(subscription)
    t.feed.start()
    await connect(t)
    t.last().receive({ subscribed: { patientIds: ['p1'] } })
    await vi.advanceTimersByTimeAsync(55 * minute)
    t.last().receive({ subscribed: { patientIds: ['p1'], more: true } })
    t.last().receive({ subscribed: { patientIds: ['p2'] } })
    expect(t.onSubscribed.mock.calls.map((c) => c[0])).toEqual([['p1'], ['p1', 'p2']])

    // A part left over from a dropped connection isn't added to the next one's reply.
    t.last().receive({ subscribed: { patientIds: ['old'], more: true } })
    t.last().serverClose(1006)
    await vi.advanceTimersByTimeAsync(minute)
    await connect(t)
    t.last().receive({ subscribed: { patientIds: ['p3'] } })
    expect(t.onSubscribed).toHaveBeenLastCalledWith(['p3'], [], subscription)
  })

  it('backs off at least a minute after 4429 (over the API’s limits), then reconnects', async () => {
    const t = setup()
    t.feed.start()
    await connect(t)
    await vi.advanceTimersByTimeAsync(5 * minute) // healthy, which would otherwise retry within 5 s
    t.last().serverClose(4429)
    expect(t.statuses.slice(-2)).toEqual(['live', 'limited'])
    // random() is 0.5: a minute and a quarter.
    await vi.advanceTimersByTimeAsync(75_000 - 1)
    expect(t.sockets).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(t.sockets).toHaveLength(2)
    // Still 'limited' while it reconnects, so the reason stays on the page.
    expect(t.statuses.slice(-2)).toEqual(['limited', 'limited'])
    await connect(t)
    expect(t.statuses.slice(-3)).toEqual(['limited', 'limited', 'live'])
    // Another failure after it is an ordinary one.
    t.last().serverClose(1006)
    await vi.advanceTimersByTimeAsync(minute)
    expect(t.statuses.slice(-3)).toEqual(['live', 'reconnecting', 'reconnecting'])
  })

  it('backs off a minute after 4429 whatever random() says, and at most a minute and a half', async () => {
    for (const [random, delay] of [
      [0, 60_000],
      [0.999, 89_970],
    ]) {
      const sockets: FakeSocket[] = []
      const feed = new LiveFeed({
        url: 'ws://x',
        getToken: async () => 'tok',
        onData() {},
        onStatus() {},
        random: () => random,
        createSocket: (url) => {
          const s = new FakeSocket(url)
          sockets.push(s)
          return s
        },
      })
      feed.start()
      sockets[0].serverClose(4429) // e.g. an eleventh connection
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(sockets).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(sockets).toHaveLength(2)
      feed.stop()
    }
  })

  it('reconnects as usual after 4409 (superseded)', async () => {
    const reconnectDelay = async (code: number) => {
      const t = setup()
      t.feed.start()
      await connect(t)
      t.last().serverClose(code)
      expect(t.statuses.at(-1)).toBe('reconnecting')
      let waited = 0
      while (t.sockets.length === 1 && waited < 5 * minute) {
        await vi.advanceTimersByTimeAsync(50)
        waited += 50
      }
      t.feed.stop()
      return waited
    }
    expect(await reconnectDelay(4409)).toBe(await reconnectDelay(1006))
  })

  it('reconnects with growing, capped delays, and resubscribes', async () => {
    const t = setup()
    t.feed.subscribe({ wards: ['ICU'], patientIds: [] })
    t.feed.start()
    // random() is 0.5, so each delay is three quarters of 1 s, 2 s, 4 s, … up to 30 s.
    const expected = [750, 1500, 3000, 6000, 12000, 22500, 22500]
    for (const delay of expected) {
      t.last().serverClose(1006)
      expect(t.statuses.at(-1)).toBe('reconnecting')
      const count = t.sockets.length
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(t.sockets.length).toBe(count)
      await vi.advanceTimersByTimeAsync(1)
      expect(t.sockets.length).toBe(count + 1)
    }
    await connect(t)
    expect(t.last().sent.at(-1)).toEqual({ subscribe: { wards: ['ICU'] } })
    // A connection that stays up 30 s resets the backoff, and the first retry
    // after it is spread over 0-5 s (random() is 0.5: 2.5 s).
    await vi.advanceTimersByTimeAsync(30_000)
    t.last().serverClose(1001)
    await vi.advanceTimersByTimeAsync(2_499)
    expect(t.sockets.length).toBe(expected.length + 1)
    await vi.advanceTimersByTimeAsync(1)
    expect(t.sockets.length).toBe(expected.length + 2)
    // If that one fails at once, backoff carries on from the start.
    t.last().serverClose(1006)
    await vi.advanceTimersByTimeAsync(1_500)
    expect(t.sockets.length).toBe(expected.length + 3)
  })

  it('spreads the first retry after a healthy connection over 0-5 s', async () => {
    for (const [random, delay] of [
      [0, 0],
      [0.9, 4_500],
    ]) {
      const sockets: FakeSocket[] = []
      const feed = new LiveFeed({
        url: 'ws://x',
        getToken: async () => 'tok',
        onData() {},
        onStatus() {},
        random: () => random,
        createSocket: (url) => {
          const s = new FakeSocket(url)
          sockets.push(s)
          return s
        },
      })
      feed.start()
      sockets[0].open()
      await vi.advanceTimersByTimeAsync(0)
      sockets[0].receive({ subscribed: {} })
      await vi.advanceTimersByTimeAsync(30_000)
      sockets[0].serverClose(1001) // e.g. the API restarting
      await vi.advanceTimersByTimeAsync(delay)
      expect(sockets).toHaveLength(2)
      feed.stop()
    }
  })

  it('keeps backing off when connections fail soon after auth', async () => {
    const t = setup()
    t.feed.start()
    const delays = [750, 1500, 3000, 6000]
    for (const delay of delays) {
      await connect(t)
      t.last().serverClose(1013) // e.g. "fell too far behind", right after auth
      const count = t.sockets.length
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(t.sockets.length).toBe(count)
      await vi.advanceTimersByTimeAsync(1)
    }
  })

  it.each([
    [4400, 'a rejected request'],
    [1009, 'a message too big'],
  ])('stops for good after %i (%s), saying so', async (code) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const t = setup()
    t.feed.start()
    await connect(t)
    t.last().serverClose(code)
    expect(t.statuses.at(-1)).toBe('rejected')
    await vi.advanceTimersByTimeAsync(5 * minute)
    expect(t.sockets).toHaveLength(1)
  })

  it('says which subscription a rejected request was for: the oldest awaiting a reply', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const rejectedWith = async (
      code: number,
      run: (t: ReturnType<typeof setup>) => Promise<void>,
    ) => {
      const onRejected = vi.fn()
      const t = setup(jwt({ iat: Date.now() / 1000, exp: Date.now() / 1000 + 3600 }))
      const feed = new LiveFeed({
        url: 'ws://x',
        getToken: t.getToken,
        onData() {},
        onStatus() {},
        onRejected,
        createSocket: (url) => {
          const s = new FakeSocket(url)
          t.sockets.push(s)
          return s
        },
      })
      await run({ ...t, feed })
      t.last().serverClose(code)
      return onRejected.mock.calls
    }
    const a = { wards: ['A'], patientIds: [] }
    const b = { wards: ['B'], patientIds: [] }
    const c = { wards: ['C'], patientIds: [] }

    // The first auth: nothing sent yet but the current subscription.
    expect(
      await rejectedWith(1009, async (t) => {
        t.feed.subscribe(a)
        t.feed.start()
        t.last().open()
        await vi.advanceTimersByTimeAsync(0)
      }),
    ).toEqual([[a]])
    // Two subscribes awaiting replies: the older.
    expect(
      await rejectedWith(1009, async (t) => {
        t.feed.subscribe(a)
        t.feed.start()
        await connect(t)
        await vi.advanceTimersByTimeAsync(1_000)
        t.feed.subscribe(b)
      }),
    ).toEqual([[a]])
    // A re-auth with a newer subscribe waiting to be sent: the one the server holds.
    expect(
      await rejectedWith(4400, async (t) => {
        t.feed.subscribe(a)
        t.feed.start()
        await connect(t)
        t.last().receive({ subscribed: {} })
        await vi.advanceTimersByTimeAsync(55 * minute - 500)
        t.feed.subscribe(b)
        t.feed.subscribe(c)
        t.last().receive({ subscribed: {} })
        await vi.advanceTimersByTimeAsync(500) // the re-auth; c still waits
      }),
    ).toEqual([[b]])
    // Not for 4403: that's about the user, not a request.
    expect(
      await rejectedWith(4403, async (t) => {
        t.feed.start()
        await connect(t)
      }),
    ).toEqual([])
  })

  it('judges how long a connection was up by elapsed time, not the clock', async () => {
    const t = setup()
    t.feed.start()
    await connect(t)
    t.last().serverClose(1013)
    await vi.advanceTimersByTimeAsync(750)
    await connect(t)
    // A clock step forward doesn't make a connection that failed at once healthy.
    vi.setSystemTime(Date.now() + 5 * minute)
    t.last().serverClose(1013)
    await vi.advanceTimersByTimeAsync(1_499)
    expect(t.sockets).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(t.sockets).toHaveLength(3)
    // A step back doesn't keep one up 30 s from resetting the backoff (2.5 s, not 3 s).
    await connect(t)
    vi.setSystemTime(Date.now() - 5 * minute)
    await vi.advanceTimersByTimeAsync(30_000)
    t.last().serverClose(1001)
    await vi.advanceTimersByTimeAsync(2_500)
    expect(t.sockets).toHaveLength(4)
  })

  it('reconnects with backoff when the token can’t be fetched', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let fail = true
    const t = setup(async () => {
      if (fail) throw new Error('auth/network-request-failed')
      return 'tok'
    })
    t.feed.start()
    t.last().open()
    await vi.advanceTimersByTimeAsync(0)
    expect(t.last().closedWith).toBe(1000)
    expect(t.statuses.at(-1)).toBe('reconnecting')
    fail = false
    await vi.advanceTimersByTimeAsync(750)
    await connect(t)
    expect(t.statuses.at(-1)).toBe('live')
  })

  it('doesn’t send a subscription before auth has been acknowledged', async () => {
    const t = setup()
    t.feed.start()
    t.last().open()
    t.feed.subscribe({ wards: ['ICU'], patientIds: [] })
    await vi.advanceTimersByTimeAsync(0)
    expect(t.last().sent).toEqual([{ auth: { token: 'tok' } }])
    t.last().receive({ subscribed: {} })
    expect(t.last().sent[1]).toEqual({ subscribe: { wards: ['ICU'] } })
  })

  it('refreshes the token before reconnecting after 4401', async () => {
    const t = setup()
    t.feed.start()
    await connect(t)
    expect(t.getToken).toHaveBeenLastCalledWith(false)
    t.last().serverClose(4401)
    await vi.advanceTimersByTimeAsync(750)
    t.last().open()
    await vi.advanceTimersByTimeAsync(0)
    expect(t.getToken).toHaveBeenLastCalledWith(true)
  })

  it('stops for good when the user isn’t on staff (4403)', async () => {
    const t = setup()
    t.feed.start()
    await connect(t)
    t.last().serverClose(4403)
    expect(t.statuses.at(-1)).toBe('forbidden')
    await vi.advanceTimersByTimeAsync(5 * minute)
    expect(t.sockets).toHaveLength(1)
  })

  it('sends a fresh token five minutes before the current one expires', async () => {
    const iat = Date.now() / 1000
    const t = setup(jwt({ iat, exp: iat + 3600 }))
    t.feed.start()
    await connect(t)
    await vi.advanceTimersByTimeAsync(55 * minute - 1)
    expect(t.last().sent.filter((m) => 'auth' in (m as object))).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(t.getToken).toHaveBeenLastCalledWith(true)
    expect(t.last().sent.filter((m) => 'auth' in (m as object))).toHaveLength(2)
  })

  it('passes on the reply to a refreshed token, with its open alerts', async () => {
    const iat = Date.now() / 1000
    const t = setup(jwt({ iat, exp: iat + 3600 }))
    t.feed.start()
    await connect(t)
    t.last().receive({ subscribed: { patientIds: ['p1'] } })
    await vi.advanceTimersByTimeAsync(55 * minute)
    // The server answers a fresh auth with the current subscription's state.
    t.last().receive({
      subscribed: {
        patientIds: ['p1'],
        openAlerts: [{ alertId: 'a2', patientId: 'p1', metric: 'METRIC_SPO2', value: 84 }],
      },
    })
    expect(t.onSubscribed).toHaveBeenCalledTimes(2)
    expect(t.onSubscribed).toHaveBeenLastCalledWith(
      ['p1'],
      [expect.objectContaining({ alertId: 'a2', patientId: 'p1' })],
      expect.anything(),
    )
  })

  it('refreshes an old cached token before it runs out', async () => {
    // Firebase hands out its cached token until 5 minutes before expiry: this
    // one was issued 50 minutes ago and has 10 left.
    const now = Date.now() / 1000
    const t = setup(jwt({ iat: now - 50 * 60, exp: now + 10 * 60 }))
    t.feed.start()
    await connect(t)
    await vi.advanceTimersByTimeAsync(5 * minute - 1)
    expect(t.getToken).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(t.getToken).toHaveBeenLastCalledWith(true)
  })

  it('can’t be made to refresh in a loop by a wrong clock: once a minute at most', async () => {
    // The workstation's clock is an hour ahead of the token issuer's, so every
    // token looks expired already.
    const iat = Date.now() / 1000 - 3600
    const t = setup(jwt({ iat, exp: iat + 3600 }))
    t.feed.start()
    await connect(t)
    await vi.advanceTimersByTimeAsync(minute - 1)
    expect(t.getToken).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(10 * minute + 1)
    // The first fetch, then one a minute for 11 minutes.
    expect(t.getToken).toHaveBeenCalledTimes(12)
  })

  it('keeps the connection when a scheduled refresh fails, and tries again in 30 s', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const iat = Date.now() / 1000
    let fail = false
    const t = setup(async () => {
      if (fail) throw new Error('auth/network-request-failed')
      return jwt({ iat, exp: iat + 3600 })
    })
    t.feed.start()
    await connect(t)
    fail = true
    await vi.advanceTimersByTimeAsync(55 * minute)
    expect(t.getToken).toHaveBeenCalledTimes(2)
    expect(t.last().closedWith).toBeNull()
    expect(t.statuses.at(-1)).toBe('live')
    fail = false
    await vi.advanceTimersByTimeAsync(30_000)
    expect(t.getToken).toHaveBeenCalledTimes(3)
    expect(t.last().sent.filter((m) => 'auth' in (m as object))).toHaveLength(2)
    expect(t.sockets).toHaveLength(1)
  })

  it('refreshes at most once a minute, whatever the token says', async () => {
    const iat = Date.now() / 1000
    const t = setup(jwt({ iat, exp: iat + 60 })) // a one-minute token
    t.feed.start()
    await connect(t)
    await vi.advanceTimersByTimeAsync(minute - 1)
    expect(t.getToken).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(t.getToken).toHaveBeenCalledTimes(2)
  })

  it('stops forcing a refresh once the refreshed token is sent', async () => {
    const iat = Date.now() / 1000
    const t = setup(jwt({ iat, exp: iat + 3600 }))
    t.feed.start()
    await connect(t)
    await vi.advanceTimersByTimeAsync(55 * minute)
    expect(t.getToken).toHaveBeenLastCalledWith(true)
    t.last().receive({ subscribed: {} }) // the reply to the refreshed auth
    t.last().serverClose(1006)
    await vi.advanceTimersByTimeAsync(750)
    t.last().open()
    await vi.advanceTimersByTimeAsync(0)
    expect(t.getToken).toHaveBeenLastCalledWith(false)
  })

  it('handles nothing after stop, and closes the socket', async () => {
    const t = setup()
    t.feed.start()
    await connect(t)
    const socket = t.last()
    t.feed.stop()
    expect(socket.closedWith).toBe(1000)
    expect(t.statuses.at(-1)).toBe('stopped')
    socket.receive({ telemetry: { patientId: 'p1' } })
    socket.serverClose(1006)
    await vi.advanceTimersByTimeAsync(5 * minute)
    expect(t.onData).not.toHaveBeenCalled()
    expect(t.sockets).toHaveLength(1)
  })

  it('stops when signed out (no token)', async () => {
    const t = setup(null)
    t.feed.start()
    t.last().open()
    await vi.advanceTimersByTimeAsync(0)
    expect(t.last().sent).toEqual([])
    expect(t.statuses.at(-1)).toBe('stopped')
    await vi.advanceTimersByTimeAsync(5 * minute)
    expect(t.sockets).toHaveLength(1)
  })
})

describe('liveUrl', () => {
  it.each([
    ['http://localhost:8000', 'ws://localhost:8000/v1/live'],
    ['https://api.example.org', 'wss://api.example.org/v1/live'],
  ])('%s → %s', (api, ws) => expect(liveUrl(api)).toBe(ws))
})

describe('tokenTimes', () => {
  it('reads the lifetime and expiry in milliseconds, or null', () => {
    expect(tokenTimes(jwt({ iat: 1_800_000_000, exp: 1_800_003_600 }))).toEqual({
      lifetimeMs: 3_600_000,
      expiresAtMs: 1_800_003_600_000,
    })
    expect(tokenTimes('not-a-jwt')).toBeNull()
    expect(tokenTimes(jwt({ exp: 1_800_000_000 }))).toBeNull()
    expect(tokenTimes(jwt({ iat: 5, exp: 5 }))).toBeNull()
  })
})

describe('fitSubscription', () => {
  it('counts an ID’s length in UTF-8 bytes, as the server does', () => {
    const ward = '病棟'.repeat(25) // 50 characters, 150 bytes
    expect(fitSubscription([ward, 'ICU'], []).subscription.wards).toEqual(['ICU'])
    const fits = 'é'.repeat(64) // 64 characters, 128 bytes
    expect(fitSubscription([fits], []).subscription.wards).toEqual([fits])
  })

  it('leaves out IDs the API rejects', () => {
    const long = 'x'.repeat(129)
    expect(fitSubscription(['ICU', '', long], ['p1', '', long])).toEqual({
      subscription: { wards: ['ICU'], patientIds: ['p1'] },
      dropped: 4,
    })
  })

  it('keeps within the count limits', () => {
    const wards = Array.from({ length: 25 }, (_, i) => `W${i}`)
    const ids = Array.from({ length: 600 }, (_, i) => `p${i}`)
    const { subscription, dropped } = fitSubscription(wards, ids)
    expect(subscription.wards).toHaveLength(20)
    expect(subscription.patientIds).toHaveLength(500)
    expect(dropped).toBe(105)
  })

  it('keeps the message within 8 KiB, dropping patients before wards', () => {
    const ids = Array.from({ length: 500 }, () => crypto.randomUUID())
    const { subscription, dropped } = fitSubscription(['ICU'], ids)
    expect(LiveFeed.subscribeBytes(subscription)).toBeLessThanOrEqual(8192)
    expect(subscription.wards).toEqual(['ICU'])
    expect(dropped).toBeGreaterThan(0)
    expect(subscription.patientIds.length).toBe(500 - dropped)
  })
})
