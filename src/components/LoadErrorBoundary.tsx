import { Component, type ReactNode } from 'react'

/**
 * Shows a message, not a blank app, if its children fail to render: in
 * practice a lazy-loaded part whose file couldn't be fetched, e.g. replaced
 * by a deploy while the tab stayed open. Reloading fetches the new files.
 * (React logs the error itself.)
 */
export class LoadErrorBoundary extends Component<
  { what: string; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (!this.state.failed) return this.props.children
    return (
      <div>
        <p className="error" role="alert">
          Couldn't load {this.props.what}. Reload the page to try again.
        </p>
        <div className="actions">
          <button type="button" onClick={() => location.reload()}>
            Reload
          </button>
        </div>
      </div>
    )
  }
}
