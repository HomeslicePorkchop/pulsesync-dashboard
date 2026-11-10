import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react'
import { useAuth } from './AuthContext'
import {
  IDLE_TIMEOUT_MS,
  IDLE_WARNING_MS,
  idleSignOutNotice,
  isIdle,
  readLastActivity,
  writeLastActivity,
} from './idle'

/**
 * Saves the last input's time, unless there's none saved: a sign-out cleared
 * it (see AuthProvider), and one that failed mustn't leave a time that keeps
 * the session alive across a reload.
 */
function saveLastActivity(time: number) {
  if (readLastActivity() !== null) writeLastActivity(time)
}

// Deliberate input only: pointer movement doesn't count, so a jittery mouse or
// a bumped cart can't keep an unattended session alive.
const activityEvents = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const

/** How often to save the last input's time, at most. */
const saveEveryMs = 5_000

/**
 * Renders `children` for a session that hasn't gone idle, and signs the user
 * out after IDLE_TIMEOUT_MS without input, so a shared ward PC left
 * unattended doesn't stay signed in. IDLE_WARNING_MS before, a warning hides
 * the page; from then on only its "Stay signed in" button keeps the session.
 * Idle time is measured with the clock rather than timers, which pause while
 * a laptop sleeps, from a time kept in session storage, which survives
 * reloads (see ./idle).
 */
export function IdleSignOut({ children }: { children: ReactNode }) {
  const { signOut } = useAuth()
  // Checked before anything renders, since a restored tab may already be idle.
  // Once expired, the page stays hidden until sign-out succeeds.
  const [expired, setExpired] = useState(() => isIdle(readLastActivity(), Date.now()))
  const lastActivity = useRef(0)
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null)
  const dialog = useRef<HTMLDivElement>(null)
  const focusBefore = useRef<Element | null>(null)
  const warningShown = useRef(false)

  const signingOut = useRef(false)
  const signOutIdle = useEffectEvent(() => {
    if (signingOut.current) return
    signingOut.current = true
    signOut(idleSignOutNotice).catch((error: unknown) => {
      // Try again at the next check (every second) rather than leave the
      // session without a timeout.
      console.error('idle sign-out failed', error)
      signingOut.current = false
    })
  })

  useEffect(() => {
    // No saved time means idle (see isIdle): 0 makes the first check sign out.
    lastActivity.current = readLastActivity() ?? 0
    let saved = 0

    const check = () => {
      const now = Date.now()
      if (now < lastActivity.current) {
        // The clock was set back: count from now, and save that, so a
        // restored tab doesn't read the future time as "just now" each time.
        lastActivity.current = now
        saveLastActivity(now)
      }
      const left = IDLE_TIMEOUT_MS - (now - lastActivity.current)
      if (left <= 0) {
        setExpired(true)
        signOutIdle()
      } else if (left <= IDLE_WARNING_MS) {
        // Note the focus before the warning makes the page inert, which can
        // move it to <body>.
        if (!warningShown.current) focusBefore.current = document.activeElement
        warningShown.current = true
        setSecondsLeft(Math.ceil(left / 1000))
      } else if (warningShown.current) {
        // Only setting the clock back gets here: the warning no longer applies.
        warningShown.current = false
        setSecondsLeft(null)
      }
    }
    const onActivity = () => {
      const now = Date.now()
      // Input once the warning is due (including on waking past the deadline)
      // doesn't keep the session; only the dialog's button does.
      if (now - lastActivity.current >= IDLE_TIMEOUT_MS - IDLE_WARNING_MS) {
        check()
        return
      }
      lastActivity.current = now
      if (now - saved >= saveEveryMs) {
        saved = now
        saveLastActivity(now)
      }
    }

    for (const type of activityEvents) {
      window.addEventListener(type, onActivity, { capture: true, passive: true })
    }
    document.addEventListener('visibilitychange', check)
    const interval = setInterval(check, 1000)
    check()
    return () => {
      for (const type of activityEvents) {
        window.removeEventListener(type, onActivity, { capture: true })
      }
      document.removeEventListener('visibilitychange', check)
      clearInterval(interval)
    }
  }, [])

  const warning = secondsLeft !== null
  useEffect(() => {
    // Focus the dialog rather than its button, so a stray Enter or Space (or a
    // barcode scanner's Enter) can't choose "Stay signed in".
    if (warning) dialog.current?.focus()
  }, [warning])

  if (expired) return <p className="status">Signing out…</p>

  const staySignedIn = () => {
    const now = Date.now()
    lastActivity.current = now
    saveLastActivity(now)
    warningShown.current = false
    setSecondsLeft(null)
    if (focusBefore.current instanceof HTMLElement) focusBefore.current.focus()
  }
  return (
    <>
      <div className="idle-content" inert={warning}>
        {children}
      </div>
      {warning && (
        <div className="idle-overlay">
          <div
            ref={dialog}
            className="card"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="idle-title"
            aria-describedby="idle-desc"
            tabIndex={-1}
          >
            <h2 id="idle-title">Are you still there?</h2>
            <p id="idle-desc">
              For patients' privacy, you'll be signed out in {secondsLeft} s unless you stay signed
              in.
            </p>
            <button type="button" onClick={staySignedIn}>
              Stay signed in
            </button>
          </div>
        </div>
      )}
    </>
  )
}
