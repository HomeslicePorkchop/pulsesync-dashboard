import { loadConfig } from './config'

const env = {
  VITE_API_BASE_URL: 'http://localhost:8000/',
  VITE_FIREBASE_API_KEY: 'key',
  VITE_FIREBASE_AUTH_DOMAIN: 'pulsesync-48c25.firebaseapp.com',
  VITE_FIREBASE_PROJECT_ID: 'pulsesync-48c25',
  VITE_FIREBASE_APP_ID: 'app',
}

describe('loadConfig', () => {
  it('reads the settings and drops a trailing slash from the API URL', () => {
    const result = loadConfig(env)
    expect(result).toEqual({
      ok: true,
      config: {
        apiBaseUrl: 'http://localhost:8000',
        firebase: {
          apiKey: 'key',
          authDomain: 'pulsesync-48c25.firebaseapp.com',
          projectId: 'pulsesync-48c25',
          appId: 'app',
        },
      },
    })
  })

  it('lists missing and blank settings', () => {
    expect(
      loadConfig({ ...env, VITE_FIREBASE_API_KEY: ' ', VITE_API_BASE_URL: undefined }),
    ).toEqual({
      ok: false,
      problems: ["VITE_API_BASE_URL isn't set", "VITE_FIREBASE_API_KEY isn't set"],
    })
  })

  it.each([
    ['https://api.example.org', true],
    ['http://localhost:8000', true],
    ['http://127.0.0.1:8000', true],
    ['http://[::1]:8000', true],
    ['http://api.example.org', false],
    ['http://192.168.1.20:8000', false],
    ['http://localhost.example.org', false],
    ['ftp://api.example.org', false],
  ])('accepts API URL %s: %s', (url, ok) => {
    const result = loadConfig({ ...env, VITE_API_BASE_URL: url })
    expect(result.ok).toBe(ok)
    if (!result.ok) expect(result.problems).toEqual(['VITE_API_BASE_URL must use https://'])
  })

  it("rejects an API URL that isn't a URL", () => {
    expect(loadConfig({ ...env, VITE_API_BASE_URL: 'not a url' })).toEqual({
      ok: false,
      problems: ["VITE_API_BASE_URL isn't a URL"],
    })
  })
})
