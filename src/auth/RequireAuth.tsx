import type { ReactNode } from 'react'
import { Navigate, useLocation } from 'react-router'
import { ApiError, unwrap } from '../api/client'
import { describeError, isAccessError } from '../api/errors'
import { useApi } from '../api/useApi'
import { StaffContext, useAuth, type AuthUser } from './AuthContext'

/**
 * Renders `children` only for a signed-in user on the staff list, sending
 * anyone signed out to /login and back here after they sign in.
 */
export function RequireAuth({ children }: { children: ReactNode }) {
  const { user } = useAuth()
  const location = useLocation()

  if (user === undefined) return <p className="status">Loading…</p>
  if (user === null) return <Navigate to="/login" replace state={{ from: location }} />
  return <StaffGate user={user}>{children}</StaffGate>
}

function StaffGate({ user, children }: { user: AuthUser; children: ReactNode }) {
  const { signOut } = useAuth()
  const me = useApi(`me:${user.uid}`, (client, signal) => unwrap(client.GET('/v1/me', { signal })))

  if (me.status === 'loading') return <p className="status">Loading…</p>
  if (me.status === 'error') {
    const status = me.error instanceof ApiError ? me.error.status : undefined
    return (
      <main className="centered">
        <div className="card" role="alert">
          <h1>{status === 403 ? 'No access' : "Couldn't load PulseSync"}</h1>
          <p>{describeError(me.error)}</p>
          <div className="actions">
            {!isAccessError(me.error) && (
              <button type="button" onClick={() => window.location.reload()}>
                Try again
              </button>
            )}
            <button type="button" className="secondary" onClick={() => void signOut()}>
              Sign out
            </button>
          </div>
        </div>
      </main>
    )
  }
  return <StaffContext.Provider value={me.data}>{children}</StaffContext.Provider>
}
