import { ApiError, AuthTokenError, PagingError } from './client'

/** Whether the error means the user should sign out: the API rejected their token or access. */
export function isAccessError(error: Error): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403)
}

/**
 * A message for people about a failed request, without raw library or server
 * internals. It assumes a read: 403 on a write can also mean "not a
 * clinician", which callers that write must describe themselves.
 */
export function describeError(error: Error): string {
  if (error instanceof AuthTokenError) {
    return "Couldn't refresh your sign-in. Check your connection, then try again."
  }
  if (error instanceof PagingError) {
    return "The server's list never came to an end, which is a fault on its side. Try again later."
  }
  if (!(error instanceof ApiError)) {
    return "The PulseSync API didn't respond. Check that it's running, then try again."
  }
  switch (error.status) {
    case 401:
      return 'Your session was rejected. Sign out and sign in again.'
    case 403:
      return "Your account isn't on the PulseSync staff list. Ask an administrator to add you."
    case 429:
      return `Too many requests. ${whenToTryAgain(error)}`
    case 503:
      return error.code === 'busy'
        ? `The server is busy. ${whenToTryAgain(error)}`
        : `The server can't check sign-ins right now. ${whenToTryAgain(error)}`
    default:
      return `The server couldn't handle the request (${error.status}). Try again.`
  }
}

/**
 * How long to wait, if the reply said (Retry-After), to match RetryButton's
 * countdown. Stated once, in words: the countdown itself isn't announced.
 */
function whenToTryAgain(error: ApiError): string {
  const seconds = Math.ceil((error.retryAfterMs ?? 0) / 1000)
  if (seconds <= 0) return 'Try again shortly.'
  return `Wait ${seconds} ${seconds === 1 ? 'second' : 'seconds'}, then try again.`
}
