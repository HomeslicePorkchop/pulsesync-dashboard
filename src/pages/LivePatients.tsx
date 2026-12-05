import { useMemo, useState } from 'react'
import { Link } from 'react-router'
import type { Patient } from '../api/client'
import { fitSubscription, type LiveStatus, type Subscription } from '../live/LiveFeed'
import { useLiveWard, type LiveWard } from '../live/useLiveWard'
import {
  WardState,
  silentFor,
  type ActiveAlert,
  type DisconnectAlert,
  type TileState,
  type VitalKey,
  type Vitals,
} from '../live/wardState'

/**
 * Live tiles for a ward's patients, or for patients with no ward, with
 * their active alerts. A ward is subscribed to by name, so its patients'
 * events arrive however many there are; patients with no ward are
 * subscribed to by ID, within the feed's limits.
 */
export function LivePatients({ patients, ward }: { patients: Patient[]; ward: string | null }) {
  // Memoized: the page re-renders every second, and fitting can re-encode.
  const { subscription, dropped, key } = useMemo(() => {
    const fit =
      ward === null
        ? fitSubscription(
            [],
            patients.map((p) => p.id),
          )
        : fitSubscription([ward], [])
    return { ...fit, key: JSON.stringify(fit.subscription) }
  }, [patients, ward])
  const view = { patients, ward, dropped }
  // A subscription to nothing would hold a connection open for no events.
  return subscription.wards.length + subscription.patientIds.length === 0 ? (
    <WithoutFeed {...view} />
  ) : (
    <WithFeed {...view} feedKey={key} subscription={subscription} />
  )
}

interface ViewProps {
  patients: Patient[]
  ward: string | null
  dropped: number
}

function WithFeed({
  feedKey,
  subscription,
  ...view
}: ViewProps & { feedKey: string; subscription: Subscription }) {
  return <PatientsView {...view} live={useLiveWard(feedKey, subscription)} />
}

/** No feed: every tile is "Not live", as the server would have said. */
function WithoutFeed(view: ViewProps) {
  const [live] = useState<LiveWard>(() => ({
    state: new WardState(),
    status: 'live',
    liveSince: null,
    wasLive: false,
    covered: new Set(),
    now: Date.now(),
  }))
  return <PatientsView {...view} live={live} />
}

function PatientsView({ patients, ward, dropped, live }: ViewProps & { live: LiveWard }) {
  const byId = new Map(patients.map((p) => [p.id, p]))

  return (
    <div className="overview">
      <div className="overview-main">
        <ConnectionBanner status={live.status} />
        {dropped > 0 && (
          <p className="notice">
            {ward === null
              ? 'Live data covers at most 500 patients without a ward, in one request; tiles marked "Not live" aren\'t covered.'
              : "Live data isn't available for this ward: the live feed doesn't accept its name."}
          </p>
        )}
        {patients.length === 0 ? (
          <p className="empty">No patients</p>
        ) : (
          <ul className="tile-grid">
            {patients.map((p) => (
              <PatientTile key={p.id} patient={p} live={live} />
            ))}
          </ul>
        )}
      </div>
      <AlertsPanel
        alerts={[
          ...live.state.allAlerts(),
          ...live.state.disconnectAlerts((id) => byId.get(id)?.device_ids ?? []),
        ]}
        byId={byId}
        now={live.now}
      />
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
    case 'limited':
      return (
        <p className="notice" role="status">
          Live data paused: this account is over PulseSync's live-data limits, usually from too many
          tabs or windows open. Close some; it will reconnect within a minute or two. Values may be
          out of date.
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
  const disconnect = live.state.disconnectAlert(patient.id, patient.device_ids)
  const name = patient.display_name || patient.id
  const label = notLive ? 'Not live' : stateLabels[shown]
  return (
    <li className={`tile tile-${shown}`} aria-label={`${name}: ${label}`}>
      <div className="tile-head">
        <Link to={`/patients/${encodeURIComponent(patient.id)}`}>{name}</Link>
        <span className="tile-state">{label}</span>
      </div>
      {disconnect && <p className="tile-note">{disconnectText(disconnect, live.now)}</p>}
      <VitalsList
        vitals={live.state.latest(patient.id)}
        dim={shown === 'disconnected' || shown === 'stale' || disconnect !== null}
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
  alerts: (ActiveAlert | DisconnectAlert)[]
  byId: Map<string, Patient>
  now: number
}) {
  const sorted = [...alerts].sort(
    (a, b) =>
      Number(b.severity === 'critical') - Number(a.severity === 'critical') ||
      b.raisedAt - a.raisedAt,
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
            return (
              <li key={a.id} className={`alert alert-${a.severity}`}>
                <span className="alert-severity">
                  {a.severity === 'critical' ? 'Critical' : 'Warning'}
                </span>{' '}
                <Link to={`/patients/${encodeURIComponent(a.patientId)}`}>
                  {patient?.display_name || a.patientId}
                </Link>
                <div>
                  {a.metric === 'device_connection' ? disconnectText(a, now) : vitalText(a)}
                </div>
                <div className="alert-age">{age(now - a.raisedAt)}</div>
              </li>
            )
          })}
        </ul>
      )}
    </aside>
  )
}

function vitalText(a: ActiveAlert): string {
  const f = vitalFormats[a.metric]
  return (
    `${f.label} ${a.value.toFixed(f.digits)} ${f.unit} (${a.above ? 'above' : 'below'} ` +
    `${a.threshold.toFixed(f.digits)} ${f.unit}` +
    `${a.windowMs > 0 ? `, ${a.windowMs / 1000} s average` : ''})`
  )
}

function disconnectText(a: DisconnectAlert, now: number): string {
  const seconds = silentFor(a, now)
  return seconds === null ? 'Device disconnected' : `Device disconnected — silent ${seconds} s`
}

function age(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s ago`
  return `${Math.floor(s / 60)} min ago`
}
