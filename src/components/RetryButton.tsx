import { useEffect, useState } from 'react'
import { ApiError } from '../api/client'

/**
 * "Try again" for a failed load. If the reply said how long to wait
 * (Retry-After, on a 429 from Kong or a 503 from the API), it does nothing
 * and counts down until then, so the whole site doesn't retry into the same
 * rate limit. It stays focusable meanwhile (aria-disabled, not disabled), and
 * takes focus when `focus` is set: after a retry that failed again, whose
 * button was replaced while loading.
 */
export function RetryButton({
  error,
  onRetry,
  focus = false,
}: {
  error: Error
  onRetry(): void
  focus?: boolean
}) {
  const until = error instanceof ApiError ? (error.retryAt ?? 0) : 0
  const [now, setNow] = useState(() => Date.now())
  const left = Math.ceil((until - now) / 1000)

  useEffect(() => {
    if (until <= now) return
    // Tick on the deadline's whole seconds, so it enables on time.
    const timer = setTimeout(() => setNow(Date.now()), (until - now) % 1000 || 1000)
    return () => clearTimeout(timer)
  }, [until, now])

  return (
    // The countdown is visual only: the error message says the wait once, and
    // the name stays "Try again", so a focused button isn't re-read each second.
    <button
      type="button"
      onClick={() => {
        if (left <= 0) onRetry()
      }}
      aria-disabled={left > 0}
      autoFocus={focus}
    >
      Try again{left > 0 && <span aria-hidden="true"> in {left} s</span>}
    </button>
  )
}
