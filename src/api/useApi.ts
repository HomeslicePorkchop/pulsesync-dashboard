import { useCallback, useEffect, useEffectEvent, useState } from 'react'
import { ApiError, type ApiClient } from './client'
import { useApiClient } from './ApiContext'

export type ApiState<T> =
  { status: 'loading' } | { status: 'error'; error: Error } | { status: 'success'; data: T }

/**
 * An ApiState, plus `reload` to load again (e.g. a "Try again" button), in
 * place, and whether it has been.
 */
export type ApiResult<T> = ApiState<T> & { reload(): void; reloaded: boolean }

/**
 * Loads data with the API client, again whenever `key` changes or `reload`
 * is called, and ignores replies to requests that a newer one superseded or
 * that unmounting cancelled. `key` must change whenever `load` would request
 * something different.
 */
export function useApi<T>(
  key: string,
  load: (client: ApiClient, signal: AbortSignal) => Promise<T>,
): ApiResult<T> {
  const client = useApiClient()
  const [attempt, setAttempt] = useState(0)
  // The key last reloaded, so `reloaded` doesn't carry over to a new key.
  const [reloadedKey, setReloadedKey] = useState<string | null>(null)
  // Each load is known by its key and attempt, so a reload shows as loading too.
  const id = `${attempt}:${key}`
  const [state, setState] = useState<{ id: string; value: ApiState<T> }>({
    id,
    value: { status: 'loading' },
  })

  const run = useEffectEvent(load)

  useEffect(() => {
    const controller = new AbortController()
    run(client, controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setState({ id, value: { status: 'success', data } })
      },
      (error: unknown) => {
        if (controller.signal.aborted) return
        const err = error instanceof Error ? error : new Error(String(error))
        // People see only a generic message for these (describeError), so keep
        // the real cause, which may be a bug rather than an outage, in devtools.
        if (!(err instanceof ApiError)) console.error(err)
        setState({ id, value: { status: 'error', error: err } })
      },
    )
    return () => controller.abort()
  }, [client, id])

  const reload = useCallback(() => {
    setAttempt((n) => n + 1)
    setReloadedKey(key)
  }, [key])
  // A reply for an older key or attempt is stale until the new one arrives.
  const value: ApiState<T> = state.id === id ? state.value : { status: 'loading' }
  return { ...value, reload, reloaded: reloadedKey === key }
}
