/** Sign out after this long with no input from the user. */
export const IDLE_TIMEOUT_MS = 15 * 60_000
/** Warn this long before signing out. */
export const IDLE_WARNING_MS = 60_000

export const idleSignOutNotice = `You were signed out after ${IDLE_TIMEOUT_MS / 60_000} minutes without activity.`

// The last input's time is kept in the tab's session storage, next to the
// Firebase session, so the session can't outlive it: a reloaded, restored,
// reopened or duplicated tab gets both back, and is signed out if the time
// is too old.
const key = 'pulsesync:lastActivity'

/** When the user last gave input in this tab, or null if never recorded. */
export function readLastActivity(): number | null {
  try {
    const value = Number(sessionStorage.getItem(key))
    return Number.isFinite(value) && value > 0 ? value : null
  } catch {
    return null
  }
}

export function writeLastActivity(time: number) {
  try {
    sessionStorage.setItem(key, String(time))
  } catch {
    // Without storage the in-memory clock still applies, but a reload resets it.
  }
}

export function clearLastActivity() {
  try {
    sessionStorage.removeItem(key)
  } catch {
    // Nothing to clear.
  }
}

/**
 * Whether a session last used at `last` has gone idle by `now`. A missing time
 * counts as idle: every sign-in records one first, so a session without one
 * didn't start in this tab's normal flow. A time in the future (the clock was
 * set back) counts as just now.
 */
export function isIdle(last: number | null, now: number): boolean {
  return last === null || now - Math.min(last, now) >= IDLE_TIMEOUT_MS
}
