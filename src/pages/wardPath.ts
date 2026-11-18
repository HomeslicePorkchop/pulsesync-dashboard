/** The ward page's path, for a ward name as GET /v1/wards lists it. */
export function wardPath(ward: string): string {
  return `/wards/${encodeURIComponent(ward)}`
}

/**
 * The ward a ward page's path names, decoded from the path as it's encoded,
 * since React Router's params turn a "%2F" in a name into "/" (so wards
 * "a%2Fb" and "a/b" would be the same page). A malformed encoding, typed
 * into the address bar, is taken as it is.
 */
export function wardFromPath(pathname: string): string {
  const segment = pathname.split('/')[2] ?? ''
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}
