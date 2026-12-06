import type { FirebaseOptions } from 'firebase/app'

export interface Config {
  apiBaseUrl: string
  firebase: FirebaseOptions
}

export type ConfigResult = { ok: true; config: Config } | { ok: false; problems: string[] }

type Env = Partial<Record<Exclude<keyof ImportMetaEnv, 'DEV' | 'PROD' | 'SSR'>, string>>

const required = [
  'VITE_API_BASE_URL',
  'VITE_FIREBASE_API_KEY',
  'VITE_FIREBASE_AUTH_DOMAIN',
  'VITE_FIREBASE_PROJECT_ID',
  'VITE_FIREBASE_APP_ID',
] as const

const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * The settings Vite built in, named one by one. Vite inlines each
 * `import.meta.env.X` it sees, but a reference to `import.meta.env` as a whole
 * inlines every VITE_* variable from the env files and the shell, including
 * ones the app never reads.
 */
function buildEnv(): Record<(typeof required)[number], string | undefined> {
  return {
    VITE_API_BASE_URL: import.meta.env.VITE_API_BASE_URL,
    VITE_FIREBASE_API_KEY: import.meta.env.VITE_FIREBASE_API_KEY,
    VITE_FIREBASE_AUTH_DOMAIN: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
    VITE_FIREBASE_PROJECT_ID: import.meta.env.VITE_FIREBASE_PROJECT_ID,
    VITE_FIREBASE_APP_ID: import.meta.env.VITE_FIREBASE_APP_ID,
  }
}

/**
 * Reads the app's settings from VITE_* variables (see .env.example). The API
 * gets every request's ID token, so it must use HTTPS unless it's on this
 * machine. That holds in dev mode too: a build run with NODE_ENV=development
 * gets DEV=true, so DEV can't tell the dev server from a deployed bundle.
 */
export function loadConfig(env: Env = buildEnv()): ConfigResult {
  const missing = required.filter((name) => !env[name]?.trim())
  if (missing.length > 0) return { ok: false, problems: missing.map((name) => `${name} isn't set`) }

  const apiBaseUrl = env.VITE_API_BASE_URL!.trim().replace(/\/+$/, '')
  let url: URL
  try {
    url = new URL(apiBaseUrl)
  } catch {
    return { ok: false, problems: ["VITE_API_BASE_URL isn't a URL"] }
  }
  const secure =
    url.protocol === 'https:' || (url.protocol === 'http:' && loopbackHosts.has(url.hostname))
  if (!secure) return { ok: false, problems: ['VITE_API_BASE_URL must use https://'] }

  return {
    ok: true,
    config: {
      apiBaseUrl,
      firebase: {
        apiKey: env.VITE_FIREBASE_API_KEY!.trim(),
        authDomain: env.VITE_FIREBASE_AUTH_DOMAIN!.trim(),
        projectId: env.VITE_FIREBASE_PROJECT_ID!.trim(),
        appId: env.VITE_FIREBASE_APP_ID!.trim(),
      },
    },
  }
}
