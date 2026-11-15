import { Component, type ReactNode } from 'react'
import { Link } from 'react-router'

type State = { failed: boolean; retried: boolean; resetKey: string }

/**
 * Shows a message in place of a page that failed to render (say, a reply
 * with a value the page doesn't handle), so the header, sign-out and other
 * pages keep working. "Try again" renders the page afresh, which loads its
 * data again; so does navigating anywhere, since `resetKey` (the location's
 * key) changes. After a retry, until the user navigates, "Try again" takes
 * focus when shown, as RetryButton's does: after a retry that failed again,
 * the one that had focus was replaced while the page loaded.
 * (React logs the error itself.)
 */
export class RouteErrorBoundary extends Component<
  { resetKey: string; children: ReactNode },
  State
> {
  state: State = { failed: false, retried: false, resetKey: this.props.resetKey }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  static getDerivedStateFromProps(
    props: { resetKey: string },
    state: State,
  ): Partial<State> | null {
    return props.resetKey === state.resetKey
      ? null
      : { failed: false, retried: false, resetKey: props.resetKey }
  }

  render() {
    if (!this.state.failed) return this.props.children
    return (
      <section aria-labelledby="route-error-title">
        <h1 id="route-error-title">Something went wrong</h1>
        <p className="error" role="alert">
          This page couldn't be shown.
        </p>
        <div className="actions">
          <button
            type="button"
            onClick={() => this.setState({ failed: false, retried: true })}
            autoFocus={this.state.retried}
          >
            Try again
          </button>
          <Link to="/">Back to the ward overview</Link>
        </div>
      </section>
    )
  }
}
