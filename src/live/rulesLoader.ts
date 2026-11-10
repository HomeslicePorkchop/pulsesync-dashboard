import { ApiError, type Schemas } from '../api/client'

type Threshold = Schemas['Threshold']

/** At most this many threshold requests at once, from one page. */
const maxInFlight = 2
/**
 * After a 429 (Kong's per-IP limit, shared by the whole site), wait this
 * long before the next request. Retry-After isn't kept by ApiError; Kong's
 * limit is per minute.
 */
const pauseAfter429Ms = 60_000

/**
 * Fetches patients' alert rules (GET /v1/patients/{id}/thresholds) when
 * alerts arrive, gently: a few at a time, pausing when the site is over
 * Kong's rate limit, and never asking again for a patient the API said
 * doesn't exist or isn't visible (404, 403).
 */
export class RulesLoader {
  private readonly fetchRules: (patientId: string) => Promise<Threshold[]>
  private readonly onRules: (patientId: string, rules: Threshold[], requestedAt: number) => void
  private readonly queue: string[] = []
  private readonly inFlight = new Set<string>()
  private readonly gaveUp = new Set<string>()
  /** Patients asked for again while their request was in flight: fetched again after it. */
  private readonly again = new Set<string>()
  private pausedUntil = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  private stopped = false

  constructor(
    fetchRules: (patientId: string) => Promise<Threshold[]>,
    onRules: (patientId: string, rules: Threshold[], requestedAt: number) => void,
  ) {
    this.fetchRules = fetchRules
    this.onRules = onRules
  }

  /** Asks for the patient's rules, unless they're already on the way or not to be had. */
  request(patientId: string) {
    if (this.stopped || this.gaveUp.has(patientId)) return
    if (this.queue.includes(patientId)) return
    if (this.inFlight.has(patientId)) {
      // The request on the way may predate whatever made this one (an alert
      // from a rule edited since), so ask again once it's back.
      this.again.add(patientId)
      return
    }
    this.queue.push(patientId)
    this.pump()
  }

  stop() {
    this.stopped = true
    clearTimeout(this.timer)
  }

  private pump() {
    if (this.stopped) return
    const wait = this.pausedUntil - Date.now()
    if (wait > 0) {
      clearTimeout(this.timer)
      this.timer = setTimeout(() => this.pump(), wait)
      return
    }
    while (this.inFlight.size < maxInFlight && this.queue.length > 0) {
      const id = this.queue.shift()!
      this.inFlight.add(id)
      const requestedAt = Date.now()
      this.fetchRules(id)
        .then((rules) => {
          if (!this.stopped) this.onRules(id, rules, requestedAt)
        })
        .catch((error: unknown) => {
          if (!(error instanceof ApiError)) return
          if (error.status === 429) {
            this.pausedUntil = Date.now() + pauseAfter429Ms
            this.queue.unshift(id)
          } else if (error.status === 403 || error.status === 404) {
            this.gaveUp.add(id)
          }
          // Otherwise the patient's next alert asks again.
        })
        .finally(() => {
          this.inFlight.delete(id)
          if (this.again.delete(id) && !this.gaveUp.has(id) && !this.queue.includes(id)) {
            this.queue.push(id)
          }
          this.pump()
        })
    }
  }
}
