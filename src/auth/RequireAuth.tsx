import type { ReactNode } from 'react'
import { Navigate, useLocation } from 'react-router'
import { ApiError, unwrap } from '../api/client'
import { describeError, isAccessError } from '../api/errors'
import { useApi } from '../api/useApi'
import { StaffContext, useAuth, type AuthUser } from './AuthContext'
import { idleSignOutNotice } from './idle'
import { IdleSignOut } from './IdleSignOut'

/**
 * Renders `children` only for a signed-in user on the staff list whose session
 * hasn't gone idle, sending anyone signed out to /login and back here after
 * they sign in. After an idle sign-out the next person to sign in may be
 * someone else, so they start at the overview instead.
 */
export function RequireAuth({ children }: { children: ReactNode }) {
  const { user, notice } = useAuth()
  const location = useLocation()

  if (user === undefined) return <p className="status">Loading…</p>
  if (user === null) {
    const state = notice === idleSignOutNotice ? undefined : { from: location }
    return <Navigate to="/login" replace state={state} />
  }
  return (
    <IdleSignOut>
      <StaffGate user={user}>{children}</StaffGate>
    </IdleSignOut>
  )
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
