import { useState } from 'react'
import { useAuth } from '../auth/AuthContext'

/**
 * Signs out. If that fails, RequireAuth replaces the page with a screen that
 * says so (see AuthState.signOutFailures); this only logs it, rather than
 * leave the promise unhandled. It stays focusable while busy (aria-disabled).
 */
export function SignOutButton({
  className = 'secondary',
  focus = false,
}: {
  className?: string
  focus?: boolean
}) {
  const { signOut } = useAuth()
  const [busy, setBusy] = useState(false)

  async function handleClick() {
    if (busy) return
    setBusy(true)
    try {
      await signOut()
    } catch (error) {
      console.error('sign-out failed', error instanceof Error ? error.name : '')
      setBusy(false)
    }
  }

  return (
    <button
      type="button"
      className={className}
      onClick={() => void handleClick()}
      aria-disabled={busy}
      autoFocus={focus}
    >
      Sign out
    </button>
  )
}
