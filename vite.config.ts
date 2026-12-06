import react from '@vitejs/plugin-react'
import { loadEnv, type Plugin } from 'vite'
import { defineConfig } from 'vitest/config'
import { contentSecurityPolicy } from './scripts/csp.ts'

/**
 * Puts the Content-Security-Policy in a build's index.html. Builds only: the
 * dev server injects inline scripts and connects to its own HMR socket.
 */
function csp(apiBaseUrl: string | undefined): Plugin {
  return {
    name: 'pulsesync-csp',
    apply: 'build',
    transformIndexHtml: () => [
      {
        tag: 'meta',
        attrs: {
          'http-equiv': 'Content-Security-Policy',
          content: contentSecurityPolicy(apiBaseUrl),
        },
        injectTo: 'head-prepend',
      },
    ],
  }
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => ({
  // The same settings the build inlines (scripts/deploy.ts reads
  // them the same way): the env files for this mode, then the shell's.
  plugins: [react(), csp(loadEnv(mode, process.cwd(), 'VITE_').VITE_API_BASE_URL)],
  server: {
    // Kong allows CORS and the live feed only from this origin
    // (DASHBOARD_ORIGINS and API_LIVE_ORIGINS in pulsesync-backend).
    port: 5173,
    strictPort: true,
  },
  preview: {
    // The same origin as the dev server, for the same reason.
    port: 5173,
    strictPort: true,
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['src/test/setup.ts'],
    restoreMocks: true,
  },
}))
