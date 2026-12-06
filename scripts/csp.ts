// The Content-Security-Policy a production build puts in index.html's <meta>
// (see vite.config.ts). It's built from VITE_API_BASE_URL, because the page
// may only connect to the API and its live feed besides Firebase Auth.
// frame-ancestors is ignored in a <meta> policy, so it's a header in
// firebase.json instead.

/** Firebase Auth's endpoints for email and password sign-in and token refresh. */
const firebaseAuthOrigins = [
  'https://identitytoolkit.googleapis.com',
  'https://securetoken.googleapis.com',
]

/**
 * The API's origin and its live feed's (same host, wss:// or ws://, as
 * liveUrl in src/live/LiveFeed.ts), or none for a missing or invalid URL: the
 * app refuses to start without one anyway.
 */
export function apiOrigins(apiBaseUrl: string | undefined): string[] {
  let url: URL
  try {
    url = new URL(apiBaseUrl?.trim() ?? '')
  } catch {
    return []
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return []
  const live = `${url.protocol === 'https:' ? 'wss:' : 'ws:'}//${url.host}`
  return [url.origin, live]
}

export function contentSecurityPolicy(apiBaseUrl: string | undefined): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    ['connect-src', "'self'", ...firebaseAuthOrigins, ...apiOrigins(apiBaseUrl)].join(' '),
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ')
}
