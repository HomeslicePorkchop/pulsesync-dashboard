import { Link, useLocation } from 'react-router'
import { ThresholdsSection } from '../thresholds/ThresholdsSection'
import { wardFromPath } from './wardPath'

/** A ward's default alert thresholds, for every patient on it without an override. */
export function WardPage() {
  const ward = wardFromPath(useLocation().pathname)
  return (
    <section aria-labelledby="ward-title">
      <p>
        <Link to="/">← Ward overview</Link>
      </p>
      <h1 id="ward-title">{ward}</h1>
      {/* Keyed, so another ward starts afresh. */}
      <ThresholdsSection key={ward} scope={{ kind: 'ward', ward }} />
    </section>
  )
}
