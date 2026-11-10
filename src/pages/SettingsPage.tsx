import { useStaff } from '../auth/AuthContext'

export function SettingsPage() {
  const staff = useStaff()
  return (
    <section aria-labelledby="settings-title">
      <h1 id="settings-title">Settings</h1>
      <h2>Your account</h2>
      <dl className="details">
        <dt>Email</dt>
        <dd>{staff.email || 'Not verified'}</dd>
        <dt>Role</dt>
        <dd>{staff.role}</dd>
      </dl>
      <p className="hint">
        {staff.role === 'clinician'
          ? 'As a clinician you can change patients’ alert thresholds.'
          : 'As a viewer you can see everything but not change alert thresholds.'}
      </p>
    </section>
  )
}
