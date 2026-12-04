import { lazy, Suspense, useState } from 'react'
import { Link, useParams } from 'react-router'
import { ApiError, unwrap } from '../api/client'
import { useApi, type ApiResult } from '../api/useApi'
import { LoadErrorBoundary } from '../components/LoadErrorBoundary'
import type { Threshold, ThresholdScope } from '../thresholds/rules'
import { ThresholdsSection } from '../thresholds/ThresholdsSection'
import { useRules } from '../thresholds/useRules'
import { ApiErrorMessage } from './ApiErrorMessage'
import { wardPath } from './wardPath'

// Loaded with the page, not the app: the charting library is most of its size.
const PatientHistorySection = lazy(() => import('../history/PatientHistorySection'))

export function PatientDetailPage() {
  const id = useParams().id ?? ''
  const patient = useApi(`patient:${id}`, (client, signal) =>
    unwrap(client.GET('/v1/patients/{id}', { params: { path: { id } }, signal })),
  )
  if (patient.status === 'loading') return <p className="status">Loading patient…</p>
  if (patient.status === 'error') {
    if (patient.error instanceof ApiError && patient.error.status === 404) {
      return (
        <section>
          <h1>Patient not found</h1>
          <p>
            There's no patient with this ID. <Link to="/">Back to the ward overview</Link>
          </p>
        </section>
      )
    }
    return <ApiErrorMessage error={patient.error} what="the patient" retry={patient} />
  }

  const p = patient.data
  return (
    <section aria-labelledby="patient-title">
      <p>
        <Link to="/">← Ward overview</Link>
      </p>
      <h1 id="patient-title">{p.display_name || p.id}</h1>
      <dl className="details">
        <dt>Patient ID</dt>
        <dd>{p.id}</dd>
        <dt>Ward</dt>
        <dd>{p.ward ? <Link to={wardPath(p.ward)}>{p.ward}</Link> : 'None'}</dd>
        <dt>Devices</dt>
        <dd>{p.device_ids.length > 0 ? p.device_ids.join(', ') : 'None'}</dd>
      </dl>
      {/* Keyed, so another patient starts with fresh live data. */}
      <PatientSections key={p.id} scope={{ kind: 'patient', id: p.id, ward: p.ward || null }} />
    </section>
  )
}

/**
 * The patient's charts and alert thresholds, with the rules in force loaded
 * once for both: the thresholds section loads them again after each change
 * it saves.
 */
function PatientSections({ scope }: { scope: Extract<ThresholdScope, { kind: 'patient' }> }) {
  const rules = useRules(scope)
  // Which of the two last reloaded them, so only its "Try again" takes focus
  // if that fails.
  const [reloadedBy, setReloadedBy] = useState<'charts' | 'section' | null>(null)
  const rulesFor = (by: 'charts' | 'section'): ApiResult<Threshold[]> => ({
    ...rules,
    reload: () => {
      setReloadedBy(by)
      rules.reload()
    },
    reloaded: rules.reloaded && reloadedBy === by,
  })
  return (
    <>
      <LoadErrorBoundary what="the vitals">
        <Suspense fallback={<p className="status">Loading vitals…</p>}>
          <PatientHistorySection patientId={scope.id} thresholds={rulesFor('charts')} />
        </Suspense>
      </LoadErrorBoundary>
      <ThresholdsSection scope={scope} rules={rulesFor('section')} />
    </>
  )
}
