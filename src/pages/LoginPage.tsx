import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Navigate, useLocation, type Location } from 'react-router'
import { useAuth } from '../auth/AuthContext'
import { signInErrorMessage } from '../auth/firebase'

export function LoginPage() {
  const { user, signIn, notice } = useAuth()
  const location = useLocation()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const noticeRef = useRef<HTMLParagraphElement>(null)

  // Screen readers don't announce a live region that renders with its text
  // already in it, so focus the notice to have it read.
  useEffect(() => {
    if (user === null && notice) noticeRef.current?.focus()
  }, [user, notice])

  if (user === undefined) return <p className="status">Loading…</p>
  if (user) return <Navigate to={returnPath(location.state)} replace />

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError(null)
    setSubmitting(true)
    try {
      await signIn(email.trim(), password)
    } catch (err) {
      setError(signInErrorMessage(err))
      setSubmitting(false)
    }
  }

  return (
    <main className="centered">
      <form className="card" onSubmit={handleSubmit} aria-labelledby="login-title">
        <h1 id="login-title">Sign in to PulseSync</h1>
        {notice && (
          <p className="notice" role="status" tabIndex={-1} ref={noticeRef}>
            {notice}
          </p>
        )}
        <label>
          Email
          <input
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </label>
        <label>
          Password
          <input
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <button type="submit" disabled={submitting}>
          {submitting ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </main>
  )
}

/** Where RequireAuth was sent from, if it's a page in this app; otherwise the overview. */
function returnPath(state: unknown): string {
  const from = (state as { from?: Partial<Location> } | null)?.from
  const path = from?.pathname
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) return '/'
  if (path === '/login') return '/'
  return path + (from?.search ?? '') + (from?.hash ?? '')
}
