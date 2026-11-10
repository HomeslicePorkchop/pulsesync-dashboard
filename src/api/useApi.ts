import { useEffect, useEffectEvent, useState } from 'react'
import { ApiError, type ApiClient } from './client'
import { useApiClient } from './ApiContext'

export type ApiState<T> =
  { status: 'loading' } | { status: 'error'; error: Error } | { status: 'success'; data: T }

/**
 * Loads data with the API client, again whenever `key` changes, and ignores
 * replies to requests that a newer one superseded or that unmounting cancelled.
 * `key` must change whenever `load` would request something different.
 */
export function useApi<T>(
  key: string,
  load: (client: ApiClient, signal: AbortSignal) => Promise<T>,
): ApiState<T> {
  const client = useApiClient()
  const [state, setState] = useState<{ key: string; value: ApiState<T> }>({
    key,
    value: { status: 'loading' },
  })

  const run = useEffectEvent(load)

  useEffect(() => {
    const controller = new AbortController()
    run(client, controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setState({ key, value: { status: 'success', data } })
      },
      (error: unknown) => {
        if (controller.signal.aborted) return
        const err = error instanceof Error ? error : new Error(String(error))
        // People see only a generic message for these (describeError), so keep
        // the real cause, which may be a bug rather than an outage, in devtools.
        if (!(err instanceof ApiError)) console.error(err)
        setState({ key, value: { status: 'error', error: err } })
      },
    )
    return () => controller.abort()
  }, [client, key])

  // A reply for an older key is stale until the new one arrives.
  return state.key === key ? state.value : { status: 'loading' }
}
