import { unwrap } from '../api/client'
import { useApi, type ApiResult } from '../api/useApi'
import { isRule, type Threshold, type ThresholdScope } from './rules'

export function checkRules(r: { thresholds?: unknown } | undefined): Threshold[] {
  // Checked here, so a bad reply shows as an error rather than breaking the page.
  if (!Array.isArray(r?.thresholds)) throw new Error('Unusable thresholds reply: bad thresholds')
  return r.thresholds.filter(isRule)
}

/**
 * A patient's or a ward's alert rules in force, loaded once for the page, so
 * the charts and the thresholds section share them.
 */
export function useRules(scope: ThresholdScope): ApiResult<Threshold[]> {
  const key = scope.kind === 'patient' ? `patient:${scope.id}` : `ward:${scope.ward}`
  return useApi(`rules:${key}`, (client, signal) =>
    (scope.kind === 'patient'
      ? unwrap(
          client.GET('/v1/patients/{id}/thresholds', {
            params: { path: { id: scope.id } },
            signal,
          }),
        )
      : unwrap(
          client.GET('/v1/wards/{ward}/thresholds', {
            params: { path: { ward: scope.ward } },
            signal,
          }),
        )
    ).then(checkRules),
  )
}
