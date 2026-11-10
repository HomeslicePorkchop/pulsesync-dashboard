import { describeError, isAccessError } from '../api/errors'
import type { ApiResult } from '../api/useApi'
import { RetryButton } from '../components/RetryButton'
import { SignOutButton } from '../components/SignOutButton'

/** A failed load's message, with "Try again" (if `retry`) or, for 401/403, "Sign out". */
export function ApiErrorMessage({
  error,
  what,
  retry,
}: {
  error: Error
  what: string
  retry?: Pick<ApiResult<unknown>, 'reload' | 'reloaded'>
}) {
  const action = isAccessError(error) ? (
    <SignOutButton focus={retry?.reloaded} />
  ) : (
    retry && <RetryButton error={error} onRetry={retry.reload} focus={retry.reloaded} />
  )
  return (
    <div>
      {/* Only the message is announced, not the buttons' changing labels. */}
      <p className="error" role="alert">
        Couldn't load {what}. {describeError(error)}
      </p>
      {action && <div className="actions">{action}</div>}
    </div>
  )
}
