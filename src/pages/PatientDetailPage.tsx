import { lazy, Suspense, useState } from 'react'
import { Link, useParams } from 'react-router'
import { ApiError, unwrap } from '../api/client'
import { useApi } from '../api/useApi'
import { LoadErrorBoundary } from '../components/LoadErrorBoundary'
import { ThresholdsSection } from '../thresholds/ThresholdsSection'
import { ApiErrorMessage } from './ApiErrorMessage'
import { wardPath } from './wardPath'

// Loaded with the page, not the app: the charting library is most of its size.
const PatientHistorySection = lazy(() => import('../history/PatientHistorySection'))

export function PatientDetailPage() {
  const id = useParams().id ?? ''
  // Bumped when a threshold is changed, so the charts load the rules again.
  const [rulesVersion, setRulesVersion] = useState(0)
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
      <LoadErrorBoundary what="the vitals">
        <Suspense fallback={<p className="status">Loading vitals…</p>}>
          <PatientHistorySection key={p.id} patientId={p.id} rulesVersion={rulesVersion} />
        </Suspense>
      </LoadErrorBoundary>
      <ThresholdsSection
        key={p.id}
        scope={{ kind: 'patient', id: p.id, ward: p.ward || null }}
        onChanged={() => setRulesVersion((n) => n + 1)}
      />
    </section>
  )
}
