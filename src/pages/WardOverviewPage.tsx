import { Link } from 'react-router'
import { unwrap, type ApiClient, type Patient, type Ward } from '../api/client'
import { useApi } from '../api/useApi'
import { ApiErrorMessage } from './ApiErrorMessage'

async function loadOverview(client: ApiClient, signal: AbortSignal) {
  const [{ wards }, { patients }] = await Promise.all([
    unwrap(client.GET('/v1/wards', { signal })),
    unwrap(client.GET('/v1/patients', { signal })),
  ])
  return { wards, patients }
}

export function WardOverviewPage() {
  const overview = useApi('overview', loadOverview)

  return (
    <section aria-labelledby="overview-title">
      <h1 id="overview-title">Ward overview</h1>
      {overview.status === 'loading' && <p className="status">Loading wards…</p>}
      {overview.status === 'error' && <ApiErrorMessage error={overview.error} what="the wards" />}
      {overview.status === 'success' && <Wards {...overview.data} />}
    </section>
  )
}

function Wards({ wards, patients }: { wards: Ward[]; patients: Patient[] }) {
  // The two lists are separate reads, so a patient may be in a ward that
  // /v1/wards didn't list yet; group by every ward either one names.
  const byWard = new Map<string, Patient[]>(wards.map((w) => [w.name, []]))
  const unassigned: Patient[] = []
  for (const p of patients) {
    if (!p.ward) unassigned.push(p)
    else if (byWard.has(p.ward)) byWard.get(p.ward)!.push(p)
    else byWard.set(p.ward, [p])
  }
  if (byWard.size === 0 && unassigned.length === 0) {
    return <p className="empty">No patients are being monitored yet.</p>
  }
  const names = [...byWard.keys()].sort((a, b) => a.localeCompare(b))
  return (
    <div className="ward-grid">
      {names.map((name) => (
        <WardCard key={name} title={name} patients={byWard.get(name)!} />
      ))}
      {unassigned.length > 0 && <WardCard title="No ward" patients={unassigned} />}
    </div>
  )
}

function WardCard({ title, patients }: { title: string; patients: Patient[] }) {
  return (
    <article className="card ward" aria-label={title}>
      <h2>
        {title} <span className="count">{patients.length}</span>
      </h2>
      {patients.length === 0 ? (
        <p className="empty">No patients</p>
      ) : (
        <ul>
          {patients.map((p) => (
            <li key={p.id}>
              <Link to={`/patients/${encodeURIComponent(p.id)}`}>{p.display_name || p.id}</Link>
            </li>
          ))}
        </ul>
      )}
    </article>
  )
}
