import createClient, { type Middleware } from 'openapi-fetch'
import type { components, paths } from './schema'

export type ApiClient = ReturnType<typeof createApiClient>
export type Schemas = components['schemas']
export type Ward = Schemas['Ward']
export type Patient = Schemas['Patient']
export type Role = Schemas['Role']

interface ApiClientOptions {
  baseUrl: string
  /** The signed-in user's Firebase ID token, or null when signed out. */
  getToken: () => Promise<string | null>
  fetch?: typeof globalThis.fetch
}

/** A typed client for the read/config API (api/openapi.yaml). */
export function createApiClient({ baseUrl, getToken, fetch }: ApiClientOptions) {
  const client = createClient<paths>({ baseUrl, fetch })
  const auth: Middleware = {
    async onRequest({ request }) {
      let token: string | null
      try {
        token = await getToken()
      } catch (cause) {
        throw new AuthTokenError(cause)
      }
      if (token) request.headers.set('Authorization', `Bearer ${token}`)
      return request
    },
  }
  client.use(auth)
  return client
}

/** The signed-in user's ID token couldn't be fetched or refreshed, so no request was sent. */
export class AuthTokenError extends Error {
  constructor(cause: unknown) {
    super("Couldn't refresh your sign-in", { cause })
    this.name = 'AuthTokenError'
  }
}

/** A paged list whose pages didn't come to an end (a server fault), so paging stopped. */
export class PagingError extends Error {
  constructor(path: string) {
    super(`${path} kept paging`)
    this.name = 'PagingError'
  }
}

/** An API reply other than 2xx. `code` is the API's stable error code, if it sent one. */
export class ApiError extends Error {
  readonly status: number
  readonly code: string | undefined
  /** How long the reply's Retry-After asked to wait (429 from Kong, 503 from the API), if it had one. */
  readonly retryAfterMs: number | undefined
  /** When that wait ends (ms since the epoch), counted from when the reply arrived. */
  readonly retryAt: number | undefined

  constructor(status: number, code: string | undefined, message: string, retryAfterMs?: number) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.retryAfterMs = retryAfterMs
    this.retryAt = retryAfterMs === undefined ? undefined : Date.now() + retryAfterMs
  }
}

/**
 * The longest Retry-After honoured, so a bad header can't disable retrying
 * for long: Kong's limit is per minute, and the API asks for a second.
 */
const maxRetryAfterMs = 2 * 60_000

/**
 * A Retry-After header's wait in ms: delay-seconds or an HTTP date (RFC 9110
 * 10.2.3), at most 2 minutes; undefined if absent or unreadable. Kong
 * exposes the header to the dashboard's origin (Access-Control-Expose-Headers).
 * Only the IMF-fixdate form of a date is read, not the obsolete RFC 850 and
 * asctime forms: Kong and the API both send delay-seconds.
 */
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (value === null) return undefined
  const v = value.trim()
  let ms: number
  if (/^\d+$/.test(v)) ms = Number(v) * 1000
  else {
    // An HTTP date is always in GMT (RFC 9110 5.6.7); Date.parse alone would
    // read things like "-5" or "1.5" as dates.
    if (!/ GMT$/.test(v)) return undefined
    const at = Date.parse(v)
    if (Number.isNaN(at)) return undefined
    ms = Math.max(0, at - now)
  }
  return Math.min(ms, maxRetryAfterMs)
}

/** Returns a reply's body, or throws an ApiError for an error reply. */
export async function unwrap<T>(
  pending: Promise<{ data?: T; error?: unknown; response: Response }>,
): Promise<T> {
  const { data, error, response } = await pending
  if (error === undefined && response.ok) return data as T
  const body = (typeof error === 'object' && error !== null ? error : {}) as {
    error?: unknown
    message?: unknown
  }
  const code = typeof body.error === 'string' ? body.error : undefined
  const message =
    typeof body.message === 'string' && body.message
      ? body.message
      : `Request failed (${response.status})`
  throw new ApiError(
    response.status,
    code,
    message,
    parseRetryAfter(response.headers.get('Retry-After')),
  )
}
