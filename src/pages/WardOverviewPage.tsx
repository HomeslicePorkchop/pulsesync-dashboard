import { useMemo } from 'react'
import { Link } from 'react-router'
import { unwrap, type ApiClient, type Patient, type Ward } from '../api/client'
import { useApi } from '../api/useApi'
import { fitSubscription, type LiveStatus } from '../live/LiveFeed'
import { useLiveWard, type LiveWard } from '../live/useLiveWard'
import type { ActiveAlert, TileState, VitalKey, Vitals } from '../live/wardState'
import { ApiErrorMessage } from './ApiErrorMessage'
import { wardPath } from './wardPath'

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
      {overview.status === 'error' && (
        <ApiErrorMessage error={overview.error} what="the wards" retry={overview} />
      )}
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
  return <LiveWards names={names} byWard={byWard} unassigned={unassigned} patients={patients} />
}

function LiveWards({
  names,
  byWard,
  unassigned,
  patients,
}: {
  names: string[]
  byWard: Map<string, Patient[]>
  unassigned: Patient[]
  patients: Patient[]
}) {
  // Subscribe by ward, plus patients with no ward by ID, within the feed's limits.
  // Memoized: the page re-renders every second, and fitting can re-encode.
  const { subscription, dropped } = useMemo(
    () =>
      fitSubscription(
        names,
        unassigned.map((p) => p.id),
      ),
    [names, unassigned],
  )
  const live = useLiveWard(JSON.stringify(subscription), subscription)
  const byId = new Map(patients.map((p) => [p.id, p]))

  return (
    <div className="overview">
      <div className="overview-main">
        <ConnectionBanner status={live.status} />
        {dropped > 0 && (
          <p className="notice">
            Live data covers at most 20 wards and 500 patients without a ward, in one request; tiles
            marked "Not live" aren't covered.
          </p>
        )}
        <div className="ward-list">
          {names.map((name) => (
            <WardCard
              key={name}
              title={name}
              ward={name}
              patients={byWard.get(name)!}
              live={live}
            />
          ))}
          {unassigned.length > 0 && <WardCard title="No ward" patients={unassigned} live={live} />}
        </div>
      </div>
      <AlertsPanel alerts={live.state.allAlerts()} byId={byId} now={live.now} />
    </div>
  )
}

function ConnectionBanner({ status }: { status: LiveStatus }) {
  switch (status) {
    case 'connecting':
      return <p className="status">Connecting to live data…</p>
    case 'reconnecting':
      return (
        <p className="notice" role="status">
          Live data interrupted. Reconnecting; values may be out of date.
        </p>
      )
    case 'rejected':
      return (
        <p className="error" role="alert">
          The server refused the live-data request. Reload the page; if it keeps happening, tell an
          administrator.
        </p>
      )
    case 'forbidden':
      return (
        <p className="error" role="alert">
          Live data isn't available for your account. Ask an administrator to check you're on the
          staff list.
        </p>
      )
    default:
      return null
  }
}

function WardCard({
  title,
  ward,
  patients,
  live,
}: {
  title: string
  /** The ward's name, to link to its page; undefined for patients with no ward. */
  ward?: string
  patients: Patient[]
  live: LiveWard
}) {
  return (
    <article className="ward" aria-label={title}>
      <h2>
        {ward ? <Link to={wardPath(ward)}>{title}</Link> : title}{' '}
        <span className="count">{patients.length}</span>
      </h2>
      {patients.length === 0 ? (
        <p className="empty">No patients</p>
      ) : (
        <ul className="tile-grid">
          {patients.map((p) => (
            <PatientTile key={p.id} patient={p} live={live} />
          ))}
        </ul>
      )}
    </article>
  )
}

const stateLabels: Record<TileState, string> = {
  critical: 'Critical',
  warning: 'Warning',
  stale: 'Out of date',
  disconnected: 'No signal',
  normal: 'Normal',
  waiting: 'Waiting for data',
  'no-device': 'No device',
}

function PatientTile({ patient, live }: { patient: Patient; live: LiveWard }) {
  const state = live.state.tileState(
    patient.id,
    patient.device_ids,
    live.now,
    live.liveSince,
    live.wasLive,
  )
  // The server's list of covered patients is a snapshot; anyone with an event
  // since (a frame or an alert, so never a patient with an alert) is covered.
  const notLive =
    live.covered !== null && !live.covered.has(patient.id) && !live.state.seen(patient.id)
  const shown = notLive ? 'waiting' : state
  const name = patient.display_name || patient.id
  const label = notLive ? 'Not live' : stateLabels[shown]
  return (
    <li className={`tile tile-${shown}`} aria-label={`${name}: ${label}`}>
      <div className="tile-head">
        <Link to={`/patients/${encodeURIComponent(patient.id)}`}>{name}</Link>
        <span className="tile-state">{label}</span>
      </div>
      <VitalsList
        vitals={live.state.latest(patient.id)}
        dim={shown === 'disconnected' || shown === 'stale'}
      />
    </li>
  )
}

const vitalFormats: Record<VitalKey, { label: string; unit: string; digits: number }> = {
  heart_rate: { label: 'HR', unit: 'bpm', digits: 0 },
  spo2: { label: 'SpO₂', unit: '%', digits: 0 },
  temperature: { label: 'Temp', unit: '°C', digits: 1 },
}

function VitalsList({ vitals, dim }: { vitals: Vitals | null; dim: boolean }) {
  return (
    <dl className={dim ? 'tile-vitals dim' : 'tile-vitals'}>
      {(Object.keys(vitalFormats) as VitalKey[]).map((key) => {
        const f = vitalFormats[key]
        const v = vitals?.[key]
        return (
          <div key={key}>
            <dt>{f.label}</dt>
            <dd>{v === undefined ? '—' : `${v.toFixed(f.digits)} ${f.unit}`}</dd>
          </div>
        )
      })}
    </dl>
  )
}

function AlertsPanel({
  alerts,
  byId,
  now,
}: {
  alerts: ActiveAlert[]
  byId: Map<string, Patient>
  now: number
}) {
  const sorted = [...alerts].sort(
    (a, b) =>
      Number(b.severity === 'critical') - Number(a.severity === 'critical') ||
      b.receivedAt - a.receivedAt,
  )
  return (
    <aside className="alerts-panel" aria-labelledby="alerts-title">
      <h2 id="alerts-title">
        Active alerts <span className="count">{alerts.length}</span>
      </h2>
      {sorted.length === 0 ? (
        <p className="empty">No active alerts</p>
      ) : (
        <ul>
          {sorted.map((a) => {
            const patient = byId.get(a.patientId)
            const f = vitalFormats[a.metric]
            return (
              <li key={a.id} className={`alert alert-${a.severity}`}>
                <span className="alert-severity">
                  {a.severity === 'critical' ? 'Critical' : 'Warning'}
                </span>{' '}
                <Link to={`/patients/${encodeURIComponent(a.patientId)}`}>
                  {patient?.display_name || a.patientId}
                </Link>
                <div>
                  {f.label} {a.value.toFixed(f.digits)} {f.unit} ({a.above ? 'above' : 'below'}{' '}
                  {a.threshold.toFixed(f.digits)} {f.unit}
                  {a.windowMs > 0 && `, ${a.windowMs / 1000} s average`})
                </div>
                <div className="alert-age">{age(now - a.receivedAt)}</div>
              </li>
            )
          })}
        </ul>
      )}
      <p className="hint">
        Alerts raised before this page opened can take up to 5 minutes to appear: the server sends
        an alert when it starts and again every 5 minutes while it lasts.
      </p>
    </aside>
  )
}

function age(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s ago`
  return `${Math.floor(s / 60)} min ago`
}
