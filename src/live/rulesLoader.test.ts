import { ApiError, type Schemas } from '../api/client'
import { RulesLoader } from './rulesLoader'

type Threshold = Schemas['Threshold']

function setup() {
  const pending = new Map<string, { resolve(r: Threshold[]): void; reject(e: unknown): void }>()
  const fetchRules = vi.fn(
    (id: string) =>
      new Promise<Threshold[]>((resolve, reject) => pending.set(id, { resolve, reject })),
  )
  const onRules = vi.fn()
  const loader = new RulesLoader(fetchRules, onRules)
  return { loader, fetchRules, onRules, pending }
}

beforeEach(() => {
  vi.useFakeTimers()
  // No jitter on pauses, unless a test says otherwise.
  vi.spyOn(Math, 'random').mockReturnValue(0)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('RulesLoader', () => {
  it('fetches at most two patients’ rules at a time, and each patient once at a time', async () => {
    const t = setup()
    for (const id of ['p1', 'p2', 'p3', 'p1']) t.loader.request(id)
    expect(t.fetchRules.mock.calls.map(([id]) => id)).toEqual(['p1', 'p2'])
    t.pending.get('p1')!.resolve([])
    await vi.advanceTimersByTimeAsync(0)
    expect(t.onRules).toHaveBeenCalledWith('p1', [], expect.any(Number))
    // p3 takes the free slot; the second ask for p1 (made while it was in
    // flight) waits its turn after.
    expect(t.fetchRules.mock.calls.map(([id]) => id)).toEqual(['p1', 'p2', 'p3'])
  })

  it('passes on when each request was made', async () => {
    const t = setup()
    const at = Date.now()
    t.loader.request('p1')
    await vi.advanceTimersByTimeAsync(500)
    t.pending.get('p1')!.resolve([])
    await vi.advanceTimersByTimeAsync(0)
    expect(t.onRules).toHaveBeenCalledWith('p1', [], at)
  })

  it('asks again after a request that was already on the way when asked', async () => {
    const t = setup()
    t.loader.request('p1')
    t.loader.request('p1') // a newer alert, maybe from a rule edited since
    expect(t.fetchRules).toHaveBeenCalledTimes(1)
    t.pending.get('p1')!.resolve([])
    await vi.advanceTimersByTimeAsync(0)
    expect(t.fetchRules).toHaveBeenCalledTimes(2)
    t.pending.get('p1')!.resolve([])
    await vi.advanceTimersByTimeAsync(0)
    expect(t.fetchRules).toHaveBeenCalledTimes(2)
  })

  it('pauses for a minute after a 429, then retries', async () => {
    const t = setup()
    t.loader.request('p1')
    t.loader.request('p2')
    t.loader.request('p3')
    t.pending.get('p1')!.reject(new ApiError(429, undefined, 'API rate limit exceeded'))
    await vi.advanceTimersByTimeAsync(0)
    expect(t.fetchRules).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(60_000 - 1)
    expect(t.fetchRules).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(t.fetchRules.mock.calls.map(([id]) => id)).toEqual(['p1', 'p2', 'p1'])
  })

  it('pauses as long as a 429’s Retry-After says', async () => {
    const t = setup()
    t.loader.request('p1')
    t.pending.get('p1')!.reject(new ApiError(429, undefined, 'limited', 5_000))
    await vi.advanceTimersByTimeAsync(4_999)
    expect(t.fetchRules).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(t.fetchRules).toHaveBeenCalledTimes(2)
  })

  it('pauses at least a second, even if Retry-After says 0', async () => {
    const t = setup()
    t.loader.request('p1')
    t.pending.get('p1')!.reject(new ApiError(429, undefined, 'limited', 0))
    await vi.advanceTimersByTimeAsync(999)
    expect(t.fetchRules).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(t.fetchRules).toHaveBeenCalledTimes(2)
  })

  it('adds up to 5 s to a pause at random, so PCs don’t all come back at once', async () => {
    vi.mocked(Math.random).mockReturnValue(0.5)
    const t = setup()
    t.loader.request('p1')
    t.pending.get('p1')!.reject(new ApiError(429, undefined, 'limited', 5_000))
    await vi.advanceTimersByTimeAsync(7_499)
    expect(t.fetchRules).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(t.fetchRules).toHaveBeenCalledTimes(2)
  })

  it('counts a Retry-After from when the reply arrived', async () => {
    const t = setup()
    t.loader.request('p1')
    const error = new ApiError(429, undefined, 'limited', 5_000)
    await vi.advanceTimersByTimeAsync(3_000) // e.g. other replies landing first
    t.pending.get('p1')!.reject(error)
    await vi.advanceTimersByTimeAsync(1_999)
    expect(t.fetchRules).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(t.fetchRules).toHaveBeenCalledTimes(2)
  })

  it.each([403, 404])('never asks again for a patient after a %i', async (status) => {
    const t = setup()
    t.loader.request('p1')
    t.pending.get('p1')!.reject(new ApiError(status, undefined, 'no'))
    await vi.advanceTimersByTimeAsync(0)
    t.loader.request('p1')
    expect(t.fetchRules).toHaveBeenCalledTimes(1)
  })

  it('asks again on the next request after another failure', async () => {
    const t = setup()
    t.loader.request('p1')
    t.pending.get('p1')!.reject(new ApiError(503, 'busy', 'busy'))
    await vi.advanceTimersByTimeAsync(0)
    t.loader.request('p1')
    expect(t.fetchRules).toHaveBeenCalledTimes(2)
  })

  it('does nothing once stopped', async () => {
    const t = setup()
    t.loader.request('p1')
    t.loader.stop()
    t.pending.get('p1')!.resolve([])
    await vi.advanceTimersByTimeAsync(0)
    t.loader.request('p2')
    expect(t.onRules).not.toHaveBeenCalled()
    expect(t.fetchRules).toHaveBeenCalledTimes(1)
  })
})
