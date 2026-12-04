import { act, render } from '@testing-library/react'
import { StrictMode } from 'react'
import { MemoryRouter, type NavigateFunction } from 'react-router'
import { expect, vi } from 'vitest'
import { App } from '../App'
import { ApiContext } from '../api/ApiContext'
import { createApiClient } from '../api/client'
import type { AuthBackend, AuthUser } from '../auth/AuthContext'
import { AuthProvider } from '../auth/AuthProvider'
import { writeLastActivity } from '../auth/idle'
import { AppErrorBoundary } from '../components/AppErrorBoundary'
import { LiveContext } from '../live/LiveContext'
import { CaptureNavigate } from './CaptureNavigate'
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

// Node's, which tests run in; the app's types are the browser's, without it.
declare function setImmediate(callback: () => void): unknown
// Kept before any test fakes it, as React's scheduler keeps its own.
const realSetImmediate = setImmediate

/**
 * Lets React run its pending effects, until `done` (at most 20 tries). An
 * update made outside act (e.g. as a fetch resolves while findBy* polls)
 * leaves them to React's scheduler: setImmediate tasks in Node, which a
 * microtask-only act can't reach, which findBy* can resolve before, and which
 * a long render spreads over several turns.
 */
export async function flushEffects(done: () => boolean) {
  for (let i = 0; i < 20 && !done(); i++) {
    await act(() => new Promise<void>((resolve) => realSetImmediate(resolve)))
  }
}

/** Asserts no live feed opens, waiting as long as flushEffects would for one. */
export async function noSocket(live: ReturnType<typeof renderApp>['live']) {
  await flushEffects(() => live.sockets.length > 0)
  expect(live.sockets).toHaveLength(0)
}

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

/**
 * The threshold section's requests besides the rules, for a patient on
 * `ward`: no defaults, no ward rules and no changes.
 */
export function emptyThresholdRoutes(patientId: string, ward: string) {
  return {
    'GET /v1/thresholds/defaults': () => json({ thresholds: [] }),
    [`GET /v1/wards/${encodeURIComponent(ward)}/thresholds`]: () => json({ thresholds: [] }),
    [`GET /v1/patients/${patientId}/thresholds/changes`]: () => json({ changes: [] }),
  }
}

/** The patient page's history and threshold requests, for a patient on `ward`, answered with no data. */
export function emptyHistoryRoutes(patientId: string, ward: string) {
  return {
    ...emptyThresholdRoutes(patientId, ward),
    [`GET /v1/patients/${patientId}/telemetry`]: () =>
      json({
        from: new Date(Date.now() - 3_600_000).toISOString(),
        to: new Date().toISOString(), // the server's now: the dashboard doesn't send `to`
        bucket_seconds: 5,
        points: [],
      }),
    [`GET /v1/patients/${patientId}/thresholds`]: () => json({ thresholds: [] }),
  }
}

export const staffRoutes = {
  'GET /v1/me': () => json({ uid: nurse.uid, email: nurse.email, role: 'clinician' }),
}

export function renderApp({
  path = '/',
  auth = fakeAuth(nurse),
  routes = {},
  lastActivity = Date.now(),
}: {
  path?: string
  auth?: ReturnType<typeof fakeAuth>
  routes?: Record<string, Handler>
  /** For a user who starts signed in: when the session was last used (null for never). */
  lastActivity?: number | null
} = {}) {
  if (auth.initialUser && lastActivity !== null) writeLastActivity(lastActivity)
  const live = fakeLive(auth.backend.getToken)
  const fetch = fakeFetch({ ...staffRoutes, ...routes })
  const api = createApiClient({
    baseUrl: 'http://api.test',
    getToken: auth.backend.getToken,
    // Like a browser's, a request already aborted when it's made (as
    // StrictMode's first effect run aborts it) never reaches the server: it's
    // neither answered nor counted.
    fetch: ((input: Request) =>
      input.signal.aborted
        ? Promise.reject(new DOMException('This operation was aborted', 'AbortError'))
        : fetch(input)) as typeof globalThis.fetch,
  })
  // As in production, a plain router (no data router's error page); tests can
  // also navigate where the app has no link.
  const navigate: { current: NavigateFunction | null } = { current: null }
  const tree = (
    <AppErrorBoundary>
      <AuthProvider backend={auth.backend}>
        <ApiContext.Provider value={api}>
          <LiveContext.Provider value={live.createFeed}>
            <MemoryRouter initialEntries={[path]}>
              <App />
              <CaptureNavigate navigateRef={navigate} />
            </MemoryRouter>
          </LiveContext.Provider>
        </ApiContext.Provider>
      </AuthProvider>
    </AppErrorBoundary>
  )
  // Under StrictMode, as main.tsx renders, so effects run twice as in development.
  const result = render(<StrictMode>{tree}</StrictMode>)
  return {
    ...result,
    auth,
    fetch,
    live,
    navigate: (to: string) => act(() => navigate.current!(to)),
  }
}
