import type { ReactNode } from 'react'
import { Link } from 'react-router'
import { unwrap, type Ward } from '../api/client'
import { useApi } from '../api/useApi'
import { ApiErrorMessage } from './ApiErrorMessage'
import { wardPath } from './wardPath'

export function WardOverviewPage() {
  // Only the wards and their counts: a ward's patients load on its page, so
  // the overview stays quick however many patients there are.
  const overview = useApi('overview', (client, signal) =>
    unwrap(client.GET('/v1/wards', { signal })),
  )

  return (
    <section aria-labelledby="overview-title">
      <h1 id="overview-title">Ward overview</h1>
      {overview.status === 'loading' && <p className="status">Loading wards…</p>}
      {overview.status === 'error' && (
        <ApiErrorMessage error={overview.error} what="the wards" retry={overview} />
      )}
      {overview.status === 'success' && (
        // An API from before unassigned counts leaves it out.
        <Wards wards={overview.data.wards} unassigned={overview.data.unassigned ?? 0} />
      )}
    </section>
  )
}

function Wards({ wards, unassigned }: { wards: Ward[]; unassigned: number }) {
  const sorted = [...wards].sort((a, b) => a.name.localeCompare(b.name))
  if (sorted.length === 0 && unassigned === 0) {
    return <p className="empty">No patients are being monitored yet.</p>
  }
  return (
    <div className="ward-list">
      {sorted.map((w) =>
        // The API can't list a ward named "" on its own (it reads ward="" as
        // every ward), so its patients have no page to link to.
        w.name ? (
          <WardCard key={w.name} title={w.name} to={wardPath(w.name)} count={w.patients} />
        ) : (
          <WardCard key="" title="Unnamed ward" to={null} count={w.patients}>
            <p className="hint">
              These patients' ward is blank, and they can't be shown yet. Ask an administrator to
              give them a ward.
            </p>
          </WardCard>
        ),
      )}
      {unassigned > 0 && <WardCard title="No ward" to="/unassigned" count={unassigned} />}
    </div>
  )
}

function WardCard({
  title,
  to,
  count,
  children,
}: {
  title: string
  to: string | null
  count: number
  children?: ReactNode
}) {
  return (
    <article className="ward" aria-label={title}>
      <h2>
        {to ? <Link to={to}>{title}</Link> : title}{' '}
        <span className="count">
          {count} <span className="visually-hidden">{count === 1 ? 'patient' : 'patients'}</span>
        </span>
      </h2>
      {children}
    </article>
  )
}
