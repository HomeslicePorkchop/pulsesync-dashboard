import { Link, useLocation } from 'react-router'
import { unwrap } from '../api/client'
import { useApi } from '../api/useApi'
import { ThresholdsSection } from '../thresholds/ThresholdsSection'
import { useRules } from '../thresholds/useRules'
import { ApiErrorMessage } from './ApiErrorMessage'
import { LivePatients } from './LivePatients'
import { wardFromPath } from './wardPath'

/** A ward's patients, live, and its default alert thresholds. */
export function WardPage() {
  const ward = wardFromPath(useLocation().pathname)
  // The route needs a name, but ward="" would ask for every patient.
  if (!ward) return <p className="error">No ward was given.</p>
  return <Ward key={ward} ward={ward} />
}

/** Keyed by the ward, so another ward starts afresh, with its own live feed. */
function Ward({ ward }: { ward: string }) {
  const patients = useApi(`ward-patients:${ward}`, (client, signal) =>
    unwrap(client.GET('/v1/patients', { params: { query: { ward } }, signal })),
  )
  const scope = { kind: 'ward', ward } as const
  const rules = useRules(scope)
  return (
    <section aria-labelledby="ward-title">
      <p>
        <Link to="/">← Ward overview</Link>
      </p>
      <h1 id="ward-title">{ward}</h1>
      <h2>Patients</h2>
      {patients.status === 'loading' && <p className="status">Loading patients…</p>}
      {patients.status === 'error' && (
        <ApiErrorMessage error={patients.error} what="the patients" retry={patients} />
      )}
      {patients.status === 'success' &&
        (patients.data.patients.length === 0 ? (
          // Any name gets an empty list, so a mistyped or made-up ward doesn't
          // look like a quiet live one.
          <p className="notice">No patients are on this ward. Check the ward name.</p>
        ) : (
          <LivePatients patients={patients.data.patients} ward={ward} />
        ))}
      <ThresholdsSection scope={scope} rules={rules} />
    </section>
  )
}
