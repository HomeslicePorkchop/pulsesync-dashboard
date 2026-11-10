import { initializeApp, type FirebaseOptions } from 'firebase/app'
import {
  browserSessionPersistence,
  initializeAuth,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signOut,
} from 'firebase/auth'
import type { AuthBackend } from './AuthContext'

/**
 * An AuthBackend that signs staff in with Firebase Auth email and password.
 * The session lasts only as long as the tab, so closing it on a shared ward PC
 * signs the user out (see also IdleSignOut).
 */
export function firebaseAuthBackend(options: FirebaseOptions): AuthBackend {
  const auth = initializeAuth(initializeApp(options), { persistence: browserSessionPersistence })
  return {
    onUserChanged: (listener) =>
      onAuthStateChanged(auth, (user) =>
        listener(user ? { uid: user.uid, email: user.email } : null),
      ),
    signIn: async (email, password) => {
      await signInWithEmailAndPassword(auth, email, password)
    },
    signOut: () => signOut(auth),
    getToken: async (forceRefresh) =>
      auth.currentUser ? auth.currentUser.getIdToken(forceRefresh) : null,
  }
}

/** A message for a failed sign-in that doesn't say whether the account exists. */
export function signInErrorMessage(error: unknown): string {
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : ''
  switch (code) {
    case 'auth/invalid-credential':
    case 'auth/invalid-email':
    case 'auth/user-not-found':
    case 'auth/wrong-password':
    case 'auth/user-disabled':
      return 'Wrong email or password.'
    case 'auth/too-many-requests':
      return 'Too many attempts. Wait a few minutes, then try again.'
    case 'auth/network-request-failed':
      return "Couldn't reach the sign-in service. Check your connection and try again."
    default:
      return "Couldn't sign in. Try again."
  }
}
