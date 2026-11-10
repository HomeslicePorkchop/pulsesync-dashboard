import { createContext, useContext } from 'react'
import type { Role } from '../api/client'

export interface AuthUser {
  uid: string
  email: string | null
}

/** Signing in and out, and the signed-in user's ID token (Firebase Auth in the app). */
export interface AuthBackend {
  /** Calls `listener` with the current user now or soon, then on every change. Returns an unsubscribe. */
  onUserChanged(listener: (user: AuthUser | null) => void): () => void
  signIn(email: string, password: string): Promise<void>
  signOut(): Promise<void>
  /**
   * The signed-in user's ID token, refreshed if it's about to expire, or
   * always if `forceRefresh`; null when signed out.
   */
  getToken(forceRefresh?: boolean): Promise<string | null>
}

export interface AuthState {
  /** undefined until the backend reports whether someone is signed in. */
  user: AuthUser | null | undefined
  signIn: AuthBackend['signIn']
  /** Signs out; `notice` is shown on the login page, e.g. to say why. */
  signOut(notice?: string): Promise<void>
  /** The last sign-out's notice, until the next sign-in. */
  notice: string | null
  /**
   * How many sign-outs have failed since the last one that worked. While
   * any have, RequireAuth shows a "Couldn't sign out" screen, not the page.
   */
  signOutFailures: number
}

export const AuthContext = createContext<AuthState | null>(null)

export function useAuth(): AuthState {
  const auth = useContext(AuthContext)
  if (!auth) throw new Error('useAuth must be used inside an AuthProvider')
  return auth
}

/** The signed-in staff member, from GET /v1/me. */
export interface StaffMember {
  uid: string
  email: string
  role: Role
}

export const StaffContext = createContext<StaffMember | null>(null)

export function useStaff(): StaffMember {
  const staff = useContext(StaffContext)
  if (!staff) throw new Error('useStaff must be used inside RequireAuth')
  return staff
}
