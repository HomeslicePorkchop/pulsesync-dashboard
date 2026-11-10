import { checkNoUnexpectedRequests, fakeFetch, json } from '../test/helpers'
import { ApiError, AuthTokenError, createApiClient, parseRetryAfter, unwrap } from './client'

function client(token: string | null, routes: Parameters<typeof fakeFetch>[0]) {
  const fetch = fakeFetch(routes)
  const api = createApiClient({
    baseUrl: 'http://api.test',
    getToken: async () => token,
    fetch: fetch as unknown as typeof globalThis.fetch,
  })
  return { api, fetch }
}

describe('createApiClient', () => {
  it('sends the ID token as a bearer token', async () => {
    const { api, fetch } = client('abc', { 'GET /v1/wards': () => json({ wards: [] }) })
    await expect(unwrap(api.GET('/v1/wards'))).resolves.toEqual({ wards: [] })
    expect(fetch.mock.calls[0][0].headers.get('Authorization')).toBe('Bearer abc')
  })

  it('sends no Authorization header when signed out', async () => {
    const { api, fetch } = client(null, { 'GET /v1/wards': () => json({ wards: [] }) })
    await unwrap(api.GET('/v1/wards'))
    expect(fetch.mock.calls[0][0].headers.has('Authorization')).toBe(false)
  })

  it("sends nothing and throws an AuthTokenError when the token can't be refreshed", async () => {
    const fetch = fakeFetch({ 'GET /v1/wards': () => json({ wards: [] }) })
    const api = createApiClient({
      baseUrl: 'http://api.test',
      getToken: () => Promise.reject(new Error('auth/network-request-failed')),
      fetch: fetch as unknown as typeof globalThis.fetch,
    })
    const err = await unwrap(api.GET('/v1/wards')).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AuthTokenError)
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('fakeFetch', () => {
  it('fails the test on a request it has no route for', async () => {
    const { api } = client('abc', {})
    await api.GET('/v1/wards').catch(() => {})
    expect(checkNoUnexpectedRequests).toThrow('GET /v1/wards')
    // The failed check cleared the list, so this test's own afterEach passes.
    expect(checkNoUnexpectedRequests).not.toThrow()
  })
})

describe('unwrap', () => {
  it("throws an ApiError with the API's code and message", async () => {
    const { api } = client('abc', {
      'GET /v1/patients/p1': () => json({ error: 'not_found', message: 'no such patient' }, 404),
    })
    const err = await unwrap(
      api.GET('/v1/patients/{id}', { params: { path: { id: 'p1' } } }),
    ).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err).toMatchObject({ status: 404, code: 'not_found', message: 'no such patient' })
  })

  it("handles Kong's rate-limit body, which has no error code", async () => {
    const { api } = client('abc', {
      'GET /v1/wards': () => json({ message: 'API rate limit exceeded' }, 429),
    })
    await expect(unwrap(api.GET('/v1/wards'))).rejects.toMatchObject({
      status: 429,
      code: undefined,
      message: 'API rate limit exceeded',
    })
  })

  it('handles an error reply with no JSON body', async () => {
    const { api } = client('abc', {
      'GET /v1/wards': () => new Response('Bad Gateway', { status: 502 }),
    })
    await expect(unwrap(api.GET('/v1/wards'))).rejects.toMatchObject({
      status: 502,
      message: 'Request failed (502)',
    })
  })
})

describe('parseRetryAfter', () => {
  const now = Date.parse('2026-11-10T12:00:00Z')
  it.each([
    ['27', 27_000],
    [' 5 ', 5_000],
    ['Tue, 10 Nov 2026 12:00:30 GMT', 30_000],
    ['Tue, 10 Nov 2026 11:59:00 GMT', 0],
    ['86400', 2 * 60_000],
  ])('reads %j as %i ms', (header, ms) => expect(parseRetryAfter(header, now)).toBe(ms))

  it.each([null, '', 'soon', '-5', '1.5'])('ignores %j', (header) =>
    expect(parseRetryAfter(header, now)).toBeUndefined(),
  )

  it('is kept on the ApiError, with when the wait ends', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const { api } = client('abc', {
      'GET /v1/wards': () =>
        new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '27' },
        }),
    })
    await expect(unwrap(api.GET('/v1/wards'))).rejects.toMatchObject({
      status: 429,
      retryAfterMs: 27_000,
      retryAt: Date.now() + 27_000,
    })
  })
})
