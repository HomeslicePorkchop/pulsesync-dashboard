import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { AuthContext, type AuthBackend, type AuthState, type AuthUser } from './AuthContext'
import { clearLastActivity, writeLastActivity } from './idle'

export function AuthProvider({ backend, children }: { backend: AuthBackend; children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null | undefined>(undefined)
  const [notice, setNotice] = useState<string | null>(null)
  const [signOutFailures, setSignOutFailures] = useState(0)

  useEffect(() => backend.onUserChanged(setUser), [backend])

  const value = useMemo<AuthState>(
    () => ({
      user,
      notice,
      signOutFailures,
      signIn: async (email, password) => {
        // Before signing in, since the session may be reported (and the app
        // rendered) before signIn resolves; IdleSignOut needs the time.
        writeLastActivity(Date.now())
        // A failed sign-out is about the last session, which may have ended
        // some other way since (or, in Firebase, ended in memory as it failed).
        setSignOutFailures(0)
        await backend.signIn(email, password)
        setNotice(null)
      },
      signOut: async (next) => {
        // Set first, since the user may become null (and the login page
        // render) before signOut resolves; put it back if it fails.
        setNotice(next ?? null)
        // First, so no leftover time can ever pair with a later session, and
        // if this fails, a reloaded or restored tab counts as idle and signs
        // out again (see isIdle). IdleSignOut doesn't save a time back.
        clearLastActivity()
        try {
          await backend.signOut()
          setSignOutFailures(0)
        } catch (error) {
          setNotice(notice)
          setSignOutFailures((n) => n + 1)
          throw error
        }
      },
    }),
    [user, notice, signOutFailures, backend],
  )
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
