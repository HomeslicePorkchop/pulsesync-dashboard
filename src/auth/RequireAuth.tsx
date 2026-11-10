import type { ReactNode } from 'react'
import { Navigate, useLocation } from 'react-router'
import { ApiError, unwrap } from '../api/client'
import { describeError, isAccessError } from '../api/errors'
import { useApi } from '../api/useApi'
import { StaffContext, useAuth, type AuthUser } from './AuthContext'
import { idleSignOutNotice } from './idle'
import { RetryButton } from '../components/RetryButton'
import { SignOutButton } from '../components/SignOutButton'
import { IdleSignOut } from './IdleSignOut'

/**
 * Renders `children` only for a signed-in user on the staff list whose session
 * hasn't gone idle, sending anyone signed out to /login and back here after
 * they sign in. After an idle sign-out the next person to sign in may be
 * someone else, so they start at the overview instead.
 */
export function RequireAuth({ children }: { children: ReactNode }) {
  const { user, notice, signOutFailures } = useAuth()
  const location = useLocation()

  if (user === undefined) return <p className="status">Loading…</p>
  if (user === null) {
    const state = notice === idleSignOutNotice ? undefined : { from: location }
    return <Navigate to="/login" replace state={state} />
  }
  return (
    <IdleSignOut>
      {signOutFailures > 0 ? (
        // Keyed, so each failure is announced and focused afresh.
        <SignOutFailed key={signOutFailures} />
      ) : (
        <StaffGate user={user}>{children}</StaffGate>
      )}
    </IdleSignOut>
  )
}

function StaffGate({ user, children }: { user: AuthUser; children: ReactNode }) {
  const me = useApi(`me:${user.uid}`, (client, signal) => unwrap(client.GET('/v1/me', { signal })))

  if (me.status === 'loading') return <p className="status">Loading…</p>
  if (me.status === 'error') {
    const status = me.error instanceof ApiError ? me.error.status : undefined
    return (
      <main className="centered">
        <div className="card">
          {/* Only the message is announced, not the buttons' changing labels. */}
          <div role="alert">
            <h1>{status === 403 ? 'No access' : "Couldn't load PulseSync"}</h1>
            <p>{describeError(me.error)}</p>
          </div>
          <div className="actions">
            {!isAccessError(me.error) && (
              <RetryButton error={me.error} onRetry={me.reload} focus={me.reloaded} />
            )}
            <SignOutButton />
          </div>
        </div>
      </main>
    )
  }
  return <StaffContext.Provider value={me.data}>{children}</StaffContext.Provider>
}

/**
 * In place of the page after a sign-out failed, so patient data isn't left
 * on screen. Firebase may still hold the session (in this tab's session
 * storage), which closing the window ends; reopening it signs out anyway,
 * since the last-activity time is gone.
 */
function SignOutFailed() {
  return (
    <main className="centered">
      <div className="card">
        <div role="alert">
          <h1>Couldn't sign out</h1>
          <p>Try again. If it keeps failing, close this browser window.</p>
        </div>
        <div className="actions">
          <SignOutButton className="" focus />
        </div>
      </div>
    </main>
  )
}
