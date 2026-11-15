import { Component, type ReactNode } from 'react'

/**
 * The last resort, around the whole app: an error outside any page (in the
 * header, the login page, or the providers) shows this instead of a blank
 * screen. Reloading starts the app afresh; the session survives it.
 * Being outside AuthProvider, this has no sign-out, and idle sign-out stops
 * while it shows. It shows no patient data and does nothing until reloaded,
 * and the reload signs out a session idle for 15 minutes, as usual.
 * (React logs the error itself.)
 */
export class AppErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (!this.state.failed) return this.props.children
    return (
      <main className="centered">
        <div className="card">
          <h1>Something went wrong</h1>
          <p className="error" role="alert">
            PulseSync hit an unexpected error. Reload the page to carry on.
          </p>
          <div className="actions">
            <button type="button" onClick={() => location.reload()}>
              Reload
            </button>
          </div>
        </div>
      </main>
    )
  }
}
