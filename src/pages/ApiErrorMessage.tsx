import { describeError, isAccessError } from '../api/errors'
import { useAuth } from '../auth/AuthContext'

export function ApiErrorMessage({ error, what }: { error: Error; what: string }) {
  const { signOut } = useAuth()
  return (
    <div role="alert">
      <p className="error">
        Couldn't load {what}. {describeError(error)}
      </p>
      {isAccessError(error) && (
        <button type="button" className="secondary" onClick={() => void signOut()}>
          Sign out
        </button>
      )}
    </div>
  )
}
