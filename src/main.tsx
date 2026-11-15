import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import { App } from './App'
import { ApiContext } from './api/ApiContext'
import { createApiClient } from './api/client'
import { AuthProvider } from './auth/AuthProvider'
import { firebaseAuthBackend } from './auth/firebase'
import { AppErrorBoundary } from './components/AppErrorBoundary'
import { loadConfig } from './config'
import { LiveContext, type CreateFeed } from './live/LiveContext'
import { LiveFeed, liveUrl } from './live/LiveFeed'
import './index.css'

const root = createRoot(document.getElementById('root')!)
const result = loadConfig()

if (!result.ok) {
  root.render(
    <main className="centered">
      <div className="card" role="alert">
        <h1>PulseSync isn't configured</h1>
        <p>Fix these VITE_* settings (see .env.example), then restart the dev server or rebuild:</p>
        <ul>
          {result.problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      </div>
    </main>,
  )
} else {
  const auth = firebaseAuthBackend(result.config.firebase)
  const api = createApiClient({ baseUrl: result.config.apiBaseUrl, getToken: auth.getToken })
  const url = liveUrl(result.config.apiBaseUrl)
  const createFeed: CreateFeed = (callbacks) =>
    new LiveFeed({ url, getToken: auth.getToken, ...callbacks })
  root.render(
    <StrictMode>
      <AppErrorBoundary>
        <AuthProvider backend={auth}>
          <ApiContext.Provider value={api}>
            <LiveContext.Provider value={createFeed}>
              <BrowserRouter>
                <App />
              </BrowserRouter>
            </LiveContext.Provider>
          </ApiContext.Provider>
        </AuthProvider>
      </AppErrorBoundary>
    </StrictMode>,
  )
}
