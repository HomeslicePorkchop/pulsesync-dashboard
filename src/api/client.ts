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

/** An API reply other than 2xx. `code` is the API's stable error code, if it sent one. */
export class ApiError extends Error {
  readonly status: number
  readonly code: string | undefined

  constructor(status: number, code: string | undefined, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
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
  throw new ApiError(response.status, code, message)
}
