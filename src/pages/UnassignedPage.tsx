import { useMemo } from 'react'
import { Link } from 'react-router'
import { unwrap } from '../api/client'
import { useApi } from '../api/useApi'
import { ApiErrorMessage } from './ApiErrorMessage'
import { LivePatients } from './LivePatients'

/** Patients in no ward, live. */
export function UnassignedPage() {
  const patients = useApi('unassigned-patients', (client, signal) =>
    unwrap(client.GET('/v1/patients', { params: { query: { unassigned: true } }, signal })),
  )
  // An API from before the unassigned filter ignores it and sends every
  // patient. Memoized, so a re-render here doesn't refit the live subscription.
  const list = patients.status === 'success' ? patients.data.patients : null
  const unassigned = useMemo(() => list?.filter((p) => !p.ward), [list])
  return (
    <section aria-labelledby="unassigned-title">
      <p>
        <Link to="/">← Ward overview</Link>
      </p>
      <h1 id="unassigned-title">No ward</h1>
      {patients.status === 'loading' && <p className="status">Loading patients…</p>}
      {patients.status === 'error' && (
        <ApiErrorMessage error={patients.error} what="the patients" retry={patients} />
      )}
      {unassigned && <LivePatients patients={unassigned} ward={null} />}
    </section>
  )
}
