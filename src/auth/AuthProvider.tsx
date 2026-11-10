import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { AuthContext, type AuthBackend, type AuthState, type AuthUser } from './AuthContext'
import { clearLastActivity, writeLastActivity } from './idle'

export function AuthProvider({ backend, children }: { backend: AuthBackend; children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null | undefined>(undefined)
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => backend.onUserChanged(setUser), [backend])

  const value = useMemo<AuthState>(
    () => ({
      user,
      notice,
      signIn: async (email, password) => {
        // Before signing in, since the session may be reported (and the app
        // rendered) before signIn resolves; IdleSignOut needs the time.
        writeLastActivity(Date.now())
        await backend.signIn(email, password)
        setNotice(null)
      },
      signOut: async (next) => {
        // Set first, since the user may become null (and the login page
        // render) before signOut resolves; put it back if it fails.
        setNotice(next ?? null)
        try {
          await backend.signOut()
          // So no leftover time can ever pair with a later session.
          clearLastActivity()
        } catch (error) {
          setNotice(notice)
          throw error
        }
      },
    }),
    [user, notice, backend],
  )
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
