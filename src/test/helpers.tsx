import { render } from '@testing-library/react'
import { StrictMode } from 'react'
import { MemoryRouter } from 'react-router'
import { expect, vi } from 'vitest'
import { App } from '../App'
import { ApiContext } from '../api/ApiContext'
import { createApiClient } from '../api/client'
import type { AuthBackend, AuthUser } from '../auth/AuthContext'
import { AuthProvider } from '../auth/AuthProvider'
import { writeLastActivity } from '../auth/idle'
import { LiveContext } from '../live/LiveContext'
import { fakeLive } from './fakeLive'

export const nurse: AuthUser = { uid: 'uid-nurse', email: 'nurse@example.com' }

/** An AuthBackend whose user the test controls; signIn succeeds unless told otherwise. */
export function fakeAuth(initial: AuthUser | null = null) {
  let user = initial
  const listeners = new Set<(user: AuthUser | null) => void>()
  const setUser = (next: AuthUser | null) => {
    user = next
    listeners.forEach((l) => l(next))
  }
  const backend = {
    onUserChanged: (listener) => {
      listeners.add(listener)
      listener(user)
      return () => listeners.delete(listener)
    },
    signIn: vi.fn(async () => setUser(nurse)),
    signOut: vi.fn(async () => setUser(null)),
    getToken: vi.fn<AuthBackend['getToken']>(async () => (user ? `token-for-${user.uid}` : null)),
  } satisfies AuthBackend
  return { backend, setUser, initialUser: initial }
}

type Handler = (request: Request) => Response | Promise<Response>

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

const unexpectedRequests: string[] = []

/**
 * Fails the test if it made a request no fakeFetch route answered. The app
 * catches the rejected fetch and just shows an error, so a test that doesn't
 * look for that error would pass without this check (run after each test).
 */
export function checkNoUnexpectedRequests() {
  const requests = unexpectedRequests.splice(0)
  if (requests.length > 0) {
    throw new Error(`requests with no fakeFetch route:\n  ${requests.join('\n  ')}`)
  }
}

/** A fetch that answers by "METHOD /path"; anything else fails the test (see checkNoUnexpectedRequests). */
export function fakeFetch(routes: Record<string, Handler>) {
  return vi.fn(async (input: Request) => {
    const url = new URL(input.url)
    const route = `${input.method} ${url.pathname}`
    const handler = routes[route]
    if (!handler) {
      // A request cancelled by unmounting needn't have been answered.
      if (!input.signal.aborted) {
        unexpectedRequests.push(`${route} (in "${expect.getState().currentTestName}")`)
      }
      throw new Error(`unexpected request ${route}`)
    }
    return handler(input)
  })
}

export const staffRoutes = {
  'GET /v1/me': () => json({ uid: nurse.uid, email: nurse.email, role: 'clinician' }),
}

export function renderApp({
  path = '/',
  auth = fakeAuth(nurse),
  routes = {},
  lastActivity = Date.now(),
  strict = false,
}: {
  path?: string
  auth?: ReturnType<typeof fakeAuth>
  routes?: Record<string, Handler>
  /** For a user who starts signed in: when the session was last used (null for never). */
  lastActivity?: number | null
  /** Render under StrictMode, as main.tsx does (effects run twice in development). */
  strict?: boolean
} = {}) {
  if (auth.initialUser && lastActivity !== null) writeLastActivity(lastActivity)
  const live = fakeLive(auth.backend.getToken)
  const fetch = fakeFetch({ ...staffRoutes, ...routes })
  const api = createApiClient({
    baseUrl: 'http://api.test',
    getToken: auth.backend.getToken,
    fetch: fetch as unknown as typeof globalThis.fetch,
  })
  const tree = (
    <AuthProvider backend={auth.backend}>
      <ApiContext.Provider value={api}>
        <LiveContext.Provider value={live.createFeed}>
          <MemoryRouter initialEntries={[path]}>
            <App />
          </MemoryRouter>
        </LiveContext.Provider>
      </ApiContext.Provider>
    </AuthProvider>
  )
  const result = render(strict ? <StrictMode>{tree}</StrictMode> : tree)
  return { ...result, auth, fetch, live }
}
