import { describe, expect, it } from 'vitest'
import { apiOrigins, contentSecurityPolicy } from './csp.ts'

describe('apiOrigins', () => {
  it('allows the API and its live feed over TLS', () => {
    expect(apiOrigins('https://34.1.2.3.sslip.io/')).toEqual([
      'https://34.1.2.3.sslip.io',
      'wss://34.1.2.3.sslip.io',
    ])
  })

  it('keeps a port and drops a path', () => {
    expect(apiOrigins(' http://localhost:8000/base ')).toEqual([
      'http://localhost:8000',
      'ws://localhost:8000',
    ])
  })

  it.each([undefined, '', 'not a url', 'ftp://example.org'])('allows nothing for %j', (url) => {
    expect(apiOrigins(url)).toEqual([])
  })
})

describe('contentSecurityPolicy', () => {
  it('lets the page connect only to itself, Firebase Auth and the API', () => {
    const connect = contentSecurityPolicy('https://api.example.org')
      .split('; ')
      .find((directive) => directive.startsWith('connect-src'))
    expect(connect).toBe(
      "connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://api.example.org wss://api.example.org",
    )
  })

  it('allows nothing else', () => {
    expect(contentSecurityPolicy('https://api.example.org').split('; ')).toEqual([
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      "connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://api.example.org wss://api.example.org",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ])
  })

  it('allows no API without a valid URL', () => {
    expect(contentSecurityPolicy(undefined)).toContain(
      "connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com;",
    )
  })
})
