import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { AuthContext, type AuthBackend, type AuthState, type AuthUser } from './AuthContext'

export function AuthProvider({ backend, children }: { backend: AuthBackend; children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null | undefined>(undefined)

  useEffect(() => backend.onUserChanged(setUser), [backend])

  const value = useMemo<AuthState>(
    () => ({ user, signIn: backend.signIn, signOut: backend.signOut }),
    [user, backend],
  )
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
