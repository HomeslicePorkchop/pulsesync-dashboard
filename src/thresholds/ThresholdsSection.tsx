import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { useApiClient } from '../api/ApiContext'
import { ApiError, AuthTokenError, unwrap } from '../api/client'
import { describeError } from '../api/errors'
import { useApi } from '../api/useApi'
import { useStaff } from '../auth/AuthContext'
import { SignOutButton } from '../components/SignOutButton'
import { ApiErrorMessage } from '../pages/ApiErrorMessage'
import {
  describeBounds,
  describeWindow,
  isChange,
  isRule,
  metrics,
  parseBounds,
  ruleId,
  ruleName,
  sortRules,
  type Threshold,
  type ThresholdChange,
} from './rules'

/** How many recent changes to show. */
const changesShown = 20

/**
 * Whose rules a section shows: a patient's (with the ward they're on, whose
 * defaults their overrides replace), or a ward's defaults.
 */
export type ThresholdScope =
  { kind: 'patient'; id: string; ward: string | null } | { kind: 'ward'; ward: string }

function checkRules(r: { thresholds?: unknown } | undefined): Threshold[] {
  // Checked here, so a bad reply shows as an error rather than breaking the page.
  if (!Array.isArray(r?.thresholds)) throw new Error('Unusable thresholds reply: bad thresholds')
  return r.thresholds.filter(isRule)
}

/**
 * A patient's or a ward's alert rules: the defaults, and the patient's or
 * ward's own settings that replace them, which clinicians can set and reset
 * here after confirming. A change is made only if the rule is still the one
 * confirmed (the API answers 409 stale_threshold otherwise, and the rules
 * load again). Every change is audited by the API, and listed under the
 * rules. `onChanged` is called after each saved change, so other parts of the
 * page can refresh.
 */
export function ThresholdsSection({
  scope,
  onChanged,
}: {
  scope: ThresholdScope
  onChanged?(): void
}) {
  const canEdit = useStaff().role === 'clinician'
  const key = scope.kind === 'patient' ? `patient:${scope.id}` : `ward:${scope.ward}`
  const rules = useApi(`rules:${key}`, (client, signal) =>
    (scope.kind === 'patient'
      ? unwrap(
          client.GET('/v1/patients/{id}/thresholds', {
            params: { path: { id: scope.id } },
            signal,
          }),
        )
      : unwrap(
          client.GET('/v1/wards/{ward}/thresholds', {
            params: { path: { ward: scope.ward } },
            signal,
          }),
        )
    ).then(checkRules),
  )
  const defaults = useApi('threshold-defaults', (client, signal) =>
    unwrap(client.GET('/v1/thresholds/defaults', { signal })).then((r) => {
      if (!Array.isArray(r?.thresholds)) throw new Error('Unusable defaults reply: bad thresholds')
      return r.thresholds.filter(isRule)
    }),
  )
  // A patient's override replaces their ward's rule in force, if they're on a
  // ward: its own default, or the global one.
  const patientWard = scope.kind === 'patient' ? scope.ward : null
  const wardRules = useApi(`ward-rules:${patientWard ?? ''}`, (client, signal) =>
    patientWard === null
      ? Promise.resolve([])
      : unwrap(
          client.GET('/v1/wards/{ward}/thresholds', {
            params: { path: { ward: patientWard } },
            signal,
          }),
        ).then(checkRules),
  )
  const fallbacks = patientWard === null ? defaults : wardRules
  const changes = useApi(`threshold-changes:${key}`, (client, signal) =>
    (scope.kind === 'patient'
      ? unwrap(
          client.GET('/v1/patients/{id}/thresholds/changes', {
            params: { path: { id: scope.id }, query: { limit: changesShown } },
            signal,
          }),
        )
      : unwrap(
          client.GET('/v1/wards/{ward}/thresholds/changes', {
            params: { path: { ward: scope.ward }, query: { limit: changesShown } },
            signal,
          }),
        )
    ).then((r) => {
      if (!Array.isArray(r?.changes)) throw new Error('Unusable changes reply: bad changes')
      return r.changes.filter(isChange)
    }),
  )

  // The last rules loaded, still shown while they load again, so the rows
  // (and any message or focus in them) stay put.
  const [lastRules, setLastRules] = useState<Threshold[] | null>(null)
  if (rules.status === 'success' && lastRules !== rules.data) setLastRules(rules.data)
  const base = rules.status === 'success' ? rules.data : lastRules
  // The last rules loaded, after they failed to load again: they may not be
  // the ones in force, so they can't be changed until they load.
  const stale = rules.status === 'error'

  // The rules in force after each change saved since the list loaded, from
  // the API's replies, so the list needn't load again to show them.
  const [saved, setSaved] = useState<{ base: Threshold[]; byId: Record<string, Threshold> } | null>(
    null,
  )
  const [notice, setNotice] = useState('')

  /**
   * Loads everything again, after a save whose outcome isn't known or that
   * the API refused because the rules or defaults aren't what this page shows.
   */
  function reloadAll() {
    rules.reload()
    defaults.reload()
    if (patientWard !== null) wardRules.reload()
    changes.reload()
    onChanged?.()
  }

  let list: ReactNode = null
  if (base) {
    const byId = saved?.base === base ? saved.byId : {}
    const shown = sortRules(base.map((t) => byId[ruleId(t)] ?? t))
    const handleSaved = (rule: Threshold | null, message: string) => {
      if (rule) {
        // Shown at once, from the reply. Functional, so two rows saved in
        // quick succession both show.
        setSaved((prev) => ({
          base,
          byId: { ...(prev?.base === base ? prev.byId : {}), [ruleId(rule)]: rule },
        }))
      }
      // And loaded again: a load already under way may predate the change,
      // and would otherwise replace it when it lands. This supersedes it.
      rules.reload()
      setNotice(message)
      changes.reload()
      onChanged?.()
    }
    // Two rules with the same metric and severity are told apart by window.
    const counts = new Map<string, number>()
    for (const t of shown) {
      const key = `${t.metric}:${t.severity}`
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    list =
      shown.length === 0 ? (
        <p className="empty">No alert rules apply to this {scope.kind}.</p>
      ) : (
        <ul className="rule-list">
          {shown.map((t) => {
            const edit = editability(t, defaults)
            return (
              <RuleItem
                key={ruleId(t)}
                scope={scope}
                rule={t}
                name={
                  counts.get(`${t.metric}:${t.severity}`)! > 1
                    ? `${ruleName(t)}, ${describeWindow(t.window_seconds)}`
                    : ruleName(t)
                }
                fallback={fallbackFor(t, fallbacks)}
                editable={canEdit && edit.ok && !stale}
                lockNote={canEdit && !stale ? edit.note : ''}
                onStart={() => setNotice('')}
                onSaved={handleSaved}
                onUncertain={reloadAll}
              />
            )
          })}
        </ul>
      )
  }

  const noSuchWard =
    scope.kind === 'ward' &&
    rules.status === 'error' &&
    rules.error instanceof ApiError &&
    rules.error.status === 404

  const noSuchWardMessage = (
    <p className="error" role="alert">
      No ward by this name has patients in PulseSync.
    </p>
  )
  // Just that, unless there are rules already shown: then above them, as
  // they were last loaded, so a message about a save in them stays.
  if (noSuchWard && !base) {
    return (
      <section aria-labelledby="thresholds-title">
        <h2 id="thresholds-title">Alert thresholds</h2>
        {noSuchWardMessage}
      </section>
    )
  }

  return (
    <section aria-labelledby="thresholds-title">
      <h2 id="thresholds-title">Alert thresholds</h2>
      <p className="hint">
        {canEdit
          ? 'Changes apply within a few seconds, and are recorded with your name.'
          : 'Only clinicians can change alert thresholds.'}{' '}
        {scope.kind === 'patient'
          ? 'Defaults apply to every patient, unless their ward has its own; an override replaces either for this patient only.'
          : "A ward's own default replaces the global one for every patient on the ward, unless the patient has an override."}
      </p>
      {/* Always present, so a new message is announced. */}
      <div role="status">{notice && <p className="notice">{notice}</p>}</div>
      {!base && rules.status === 'loading' && <p className="status">Loading alert thresholds…</p>}
      {noSuchWard
        ? noSuchWardMessage
        : rules.status === 'error' && (
            <ApiErrorMessage error={rules.error} what="the alert thresholds" retry={rules} />
          )}
      {stale && base && (
        <p className="hint">
          These are the rules last loaded, and may be out of date. They can be changed once they
          load again.
        </p>
      )}
      {list}
      {defaults.status === 'error' && (
        <ApiErrorMessage error={defaults.error} what="the default rules" retry={defaults} />
      )}
      {patientWard !== null && wardRules.status === 'error' && (
        <ApiErrorMessage
          error={wardRules.error}
          what="the ward's default rules"
          retry={wardRules}
        />
      )}
      <h3>Recent changes</h3>
      {changes.status === 'loading' && <p className="status">Loading changes…</p>}
      {changes.status === 'error' && (
        <ApiErrorMessage error={changes.error} what="the changes" retry={changes} />
      )}
      {changes.status === 'success' && <ChangeList changes={changes.data} />}
    </section>
  )
}

/**
 * The rule an override (or a ward's own default) replaces, from the rules
 * below it: null if there's none, undefined if they're not known.
 */
function fallbackFor(
  rule: Threshold,
  fallbacks: { status: 'loading' } | { status: 'error' } | { status: 'success'; data: Threshold[] },
): Threshold | null | undefined {
  if (fallbacks.status !== 'success') return undefined
  return fallbacks.data.find((d) => ruleId(d) === ruleId(rule)) ?? null
}

/**
 * Whether a rule can be changed here. The API finds an override (or a
 * ward's default) by metric and severity alone, at the window of the one
 * global default rule with those: so a rule can be changed only if that
 * default exists, is the only one, and has its window. Otherwise a change
 * would land on a different rule than the one shown, or fail. `note` says
 * why not.
 */
function editability(
  rule: Threshold,
  defaults: { status: 'loading' } | { status: 'error' } | { status: 'success'; data: Threshold[] },
): { ok: boolean; note: string } {
  if (defaults.status === 'loading') return { ok: false, note: '' }
  if (defaults.status === 'error') {
    return { ok: false, note: 'It can be changed once the default rules have loaded.' }
  }
  const same = defaults.data.filter((d) => d.metric === rule.metric && d.severity === rule.severity)
  if (same.length !== 1 || same[0].window_seconds !== rule.window_seconds) {
    return { ok: false, note: "It can't be changed here: it doesn't match a single default rule." }
  }
  return { ok: true, note: '' }
}

// An edit, and its confirmation, keep the rule the form was filled from
// (`from`): the change is confirmed against those bounds, and the API is told
// so (expected_*), so a reload while it's open can't change what's being
// agreed to, or pair the form's other bound with a newer rule. `focus` moves
// focus to Edit once, when it's next shown.
type Mode =
  | { kind: 'view'; focus: boolean }
  | { kind: 'edit'; from: Threshold; minText: string; maxText: string; error: string }
  | {
      kind: 'confirm-set'
      from: Threshold
      minText: string
      maxText: string
      min: number | null
      max: number | null
    }
  // What it restores, as known when the confirmation opened: a reload of the
  // rules below it mustn't change the question being confirmed.
  | { kind: 'confirm-reset'; from: Threshold; fallback: Threshold | null }

function RuleItem({
  scope,
  rule,
  name,
  fallback,
  editable,
  lockNote,
  onStart,
  onSaved,
  onUncertain,
}: {
  scope: ThresholdScope
  rule: Threshold
  /** The rule's name, with its window if another rule shares its metric and severity. */
  name: string
  /** The rule this one replaces, if it's the patient's or ward's own: null if there's none, undefined if not known. */
  fallback: Threshold | null | undefined
  editable: boolean
  /** Why a clinician can't change it, if they can't. */
  lockNote: string
  onStart(): void
  onSaved(rule: Threshold | null, message: string): void
  /** A save failed in a way that leaves unknown whether it took effect. */
  onUncertain(): void
}) {
  const client = useApiClient()
  const [mode, setMode] = useState<Mode>({ kind: 'view', focus: false })
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<{ message: string; signOut: boolean } | null>(null)
  const { title, noun, unit, lo, hi } = metrics[rule.metric]
  const id = ruleId(rule).replaceAll(':', '-')
  const current = describeBounds(rule.metric, rule.min_value, rule.max_value)
  // Whether it's the patient's or ward's own setting, which can be reset.
  const own = rule.source === (scope.kind === 'patient' ? 'override' : 'ward')

  function startEditing() {
    onStart()
    setSaveError(null)
    setMode({
      kind: 'edit',
      from: rule,
      minText: rule.min_value === null ? '' : String(rule.min_value),
      maxText: rule.max_value === null ? '' : String(rule.max_value),
      error: '',
    })
  }

  function review(event: FormEvent) {
    event.preventDefault()
    if (mode.kind !== 'edit') return
    const { from } = mode
    const parsed = parseBounds(from.metric, mode.minText, mode.maxText)
    if (!parsed.ok) {
      setMode({ ...mode, error: parsed.message })
    } else if (parsed.min === from.min_value && parsed.max === from.max_value) {
      const bounds = describeBounds(from.metric, from.min_value, from.max_value)
      setMode({ ...mode, error: `That's already in force: alerts ${bounds}.` })
    } else {
      setSaveError(null)
      setMode({
        kind: 'confirm-set',
        from,
        minText: mode.minText,
        maxText: mode.maxText,
        min: parsed.min,
        max: parsed.max,
      })
    }
  }

  async function save() {
    if (saving || (mode.kind !== 'confirm-set' && mode.kind !== 'confirm-reset')) return
    setSaving(true)
    setSaveError(null)
    const reset = mode.kind === 'confirm-reset'
    const rulePath = { metric: rule.metric, severity: rule.severity }
    // The rule as loaded, its updated_at exactly as received: the API keeps
    // microseconds, which a Date would lose.
    const { from } = mode
    const expected = {
      expected_min: from.min_value,
      expected_max: from.max_value,
      expected_updated_at: from.updated_at,
    }
    const query = {
      expected_min: String(from.min_value),
      expected_max: String(from.max_value),
      expected_updated_at: from.updated_at,
    }
    const body =
      mode.kind === 'confirm-set' ? { min_value: mode.min, max_value: mode.max, ...expected } : null
    try {
      let reply: Threshold
      if (scope.kind === 'patient') {
        const path = { id: scope.id, ...rulePath }
        reply = body
          ? await unwrap(
              client.PUT('/v1/patients/{id}/thresholds/{metric}/{severity}', {
                params: { path },
                body,
              }),
            )
          : await unwrap(
              client.DELETE('/v1/patients/{id}/thresholds/{metric}/{severity}', {
                params: { path, query },
              }),
            )
      } else {
        const path = { ward: scope.ward, ...rulePath }
        reply = body
          ? await unwrap(
              client.PUT('/v1/wards/{ward}/thresholds/{metric}/{severity}', {
                params: { path },
                body,
              }),
            )
          : await unwrap(
              client.DELETE('/v1/wards/{ward}/thresholds/{metric}/{severity}', {
                params: { path, query },
              }),
            )
      }
      const next = isRule(reply) && ruleId(reply) === ruleId(rule) ? reply : null
      const now = next ? describeBounds(next.metric, next.min_value, next.max_value) : null
      onSaved(
        next,
        reset
          ? `Reset: ${name} is back to ${defaultName(next ?? (mode.kind === 'confirm-reset' ? mode.fallback : null))}${now ? `, alerting ${now}` : ''}.`
          : `Saved: ${name} now alerts ${now ?? 'with the new bounds'}.`,
      )
      setMode({ kind: 'view', focus: true })
    } catch (error) {
      const failure = describeSaveError(error, reset, scope.kind)
      setSaveError({ message: failure.message, signOut: failure.signOut })
      if (failure.reload) {
        // The rules shown may not be the ones in force: show those instead,
        // rather than ask to confirm a change from bounds that aren't. A
        // change is made again from the rule in force (Edit fills its form
        // from that), so neither bound carries over from the rule replaced.
        onUncertain()
        setMode({ kind: 'view', focus: true })
      }
    } finally {
      setSaving(false)
    }
  }

  const confirming = mode.kind === 'confirm-set' || mode.kind === 'confirm-reset'
  const errorId = `${id}-error`

  return (
    <li className="rule">
      <h3>{name}</h3>
      <p>
        Alerts {current} ({describeWindow(rule.window_seconds)}).
      </p>
      <p className="hint">
        {describeSource(rule, scope, own, fallback)}
        {lockNote && ` ${lockNote}`}
      </p>

      {mode.kind === 'view' && editable && (
        <div className="actions">
          <button
            type="button"
            className="secondary"
            onClick={startEditing}
            aria-label={`Edit ${name}`}
            autoFocus={mode.focus}
            // Once: a reload re-creates the button, and it mustn't take focus
            // again, from wherever it has moved to since.
            onFocus={() => {
              if (mode.focus) setMode({ kind: 'view', focus: false })
            }}
          >
            Edit
          </button>
          {/* Only once it's known what a reset restores, so the confirmation can say. */}
          {own && fallback !== undefined && (
            <button
              type="button"
              className="secondary"
              onClick={() => {
                onStart()
                setSaveError(null)
                setMode({ kind: 'confirm-reset', from: rule, fallback })
              }}
              aria-label={`Reset ${name} to ${defaultName(fallback)}`}
            >
              Reset to {fallback?.source === 'ward' ? "ward's default" : 'default'}
            </button>
          )}
        </div>
      )}

      {mode.kind === 'edit' && (
        <form onSubmit={review} aria-label={`Edit ${name}`} noValidate>
          <div className="bounds">
            <label>
              Alert below ({unit})
              <input
                inputMode="decimal"
                autoComplete="off"
                value={mode.minText}
                onChange={(e) => setMode({ ...mode, minText: e.target.value, error: '' })}
                aria-describedby={mode.error ? `${id}-hint ${errorId}` : `${id}-hint`}
                aria-invalid={mode.error !== ''}
                autoFocus
              />
            </label>
            <label>
              Alert above ({unit})
              <input
                inputMode="decimal"
                autoComplete="off"
                value={mode.maxText}
                onChange={(e) => setMode({ ...mode, maxText: e.target.value, error: '' })}
                aria-describedby={mode.error ? `${id}-hint ${errorId}` : `${id}-hint`}
                aria-invalid={mode.error !== ''}
              />
            </label>
          </div>
          <p className="hint" id={`${id}-hint`}>
            {title} from {lo} to {hi} {unit}. Leave one blank for no bound on that side.
          </p>
          {mode.error && (
            <p className="error" role="alert" id={errorId}>
              {mode.error}
            </p>
          )}
          <div className="actions">
            <button type="submit">Review change</button>
            <button
              type="button"
              className="secondary"
              onClick={() => setMode({ kind: 'view', focus: true })}
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {confirming && (
        <div className="confirm">
          <Question>
            {mode.kind === 'confirm-set'
              ? `Change ${name} from alerting ${describeBounds(rule.metric, mode.from.min_value, mode.from.max_value)} to alerting ${describeBounds(rule.metric, mode.min, mode.max)}?`
              : mode.fallback
                ? `Reset ${name} to ${defaultName(mode.fallback)}, alerting ${describeBounds(mode.fallback.metric, mode.fallback.min_value, mode.fallback.max_value)}?`
                : `Reset ${name} to the default?`}{' '}
            It applies within a few seconds.
            {mode.kind === 'confirm-set' && mode.from.min_value !== null && mode.min === null && (
              <strong>
                {' '}
                It will no longer raise a {rule.severity} alert on low {noun}.
              </strong>
            )}
            {mode.kind === 'confirm-set' && mode.from.max_value !== null && mode.max === null && (
              <strong>
                {' '}
                It will no longer raise a {rule.severity} alert on high {noun}.
              </strong>
            )}
          </Question>
        </div>
      )}

      {saveError && (
        <div>
          <p className="error" role="alert">
            Couldn't save the change. {saveError.message}
          </p>
          {saveError.signOut && (
            <div className="actions">
              <SignOutButton />
            </div>
          )}
        </div>
      )}

      {confirming && (
        <div className="actions">
          <button type="button" onClick={save} aria-disabled={saving}>
            {saving ? 'Saving…' : mode.kind === 'confirm-set' ? 'Save change' : 'Reset'}
          </button>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              if (saving) return
              setSaveError(null)
              setMode(
                mode.kind === 'confirm-set'
                  ? {
                      kind: 'edit',
                      from: mode.from,
                      minText: mode.minText,
                      maxText: mode.maxText,
                      error: '',
                    }
                  : { kind: 'view', focus: true },
              )
            }}
            aria-disabled={saving}
          >
            Back
          </button>
        </div>
      )}
    </li>
  )
}

/**
 * The confirmation's question, focused when shown, so it's what a screen
 * reader reads next and a held Enter key can't also press "Save change".
 */
function Question({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLParagraphElement>(null)
  useEffect(() => ref.current?.focus(), [])
  return (
    <p ref={ref} tabIndex={-1}>
      {children}
    </p>
  )
}

/** "the ward's default" for a ward's rule, else "the default". */
function defaultName(rule: Threshold | null): string {
  return rule?.source === 'ward' ? "the ward's default" : 'the default'
}

/** Whose rule it is, and for the patient's or ward's own, what it replaces. */
function describeSource(
  rule: Threshold,
  scope: ThresholdScope,
  own: boolean,
  fallback: Threshold | null | undefined,
): string {
  if (own) {
    const whose =
      scope.kind === 'patient' ? "This patient's own setting." : "This ward's own setting."
    return `${whose} ${describeDefault(fallback)}`.trimEnd()
  }
  if (rule.source === 'ward') return "The ward's default."
  return 'The default.'
}

function describeDefault(fallback: Threshold | null | undefined): string {
  if (fallback === undefined) return ''
  if (fallback === null) return 'There is no default rule for it.'
  const bounds = describeBounds(fallback.metric, fallback.min_value, fallback.max_value)
  return fallback.source === 'ward'
    ? `The ward's default alerts ${bounds}.`
    : `The default alerts ${bounds}.`
}

/** For a save that may or may not have taken effect. */ const uncertain =
  "The PulseSync API didn't answer, so the change may or may not have been saved. The rules and changes are loading again: check them before trying again."

/**
 * Why a save failed, and whether the rules shown should load again: when
 * the request may have taken effect (no reply), or the API said the rules
 * aren't what this page shows (404, 409). describeError assumes a read; a
 * write's 403 can also mean the user isn't a clinician (any more), and 400
 * and 409 carry the API's own explanation, meant for people.
 */
function describeSaveError(
  error: unknown,
  reset: boolean,
  scope: ThresholdScope['kind'],
): { message: string; reload: boolean; signOut: boolean } {
  const err = error instanceof Error ? error : new Error(String(error))
  if (err instanceof ApiError) {
    switch (err.status) {
      case 400:
        return { message: `The server said: ${err.message}.`, reload: false, signOut: false }
      case 401:
        return { message: describeError(err), reload: false, signOut: true }
      case 403:
        return {
          message:
            'Only clinicians on the staff list can change thresholds. Reload the page to check your role.',
          reload: false,
          signOut: false,
        }
      case 404:
        return {
          message: reset
            ? `There was no ${scope === 'patient' ? 'override' : 'ward default'} to reset: someone may have reset it already. The rules in force are shown again.`
            : scope === 'patient'
              ? 'The patient is no longer in PulseSync.'
              : "The ward has no patients any more, so its defaults can't be set.",
          reload: reset,
          signOut: false,
        }
      case 502:
      case 504:
        // From the gateway: the API may have saved the change before it gave up.
        return { message: uncertain, reload: true, signOut: false }
      case 409:
        // stale_threshold: the rule changed since it was loaded. no_default:
        // the default rule it depends on did.
        return {
          message: `The server said: ${err.message}. The rules in force are shown again.`,
          reload: true,
          signOut: false,
        }
    }
    return { message: describeError(err), reload: false, signOut: false }
  }
  if (err instanceof AuthTokenError) {
    // Nothing was sent.
    return { message: describeError(err), reload: false, signOut: false }
  }
  console.error(err)
  return { message: uncertain, reload: true, signOut: false }
}

function ChangeList({ changes }: { changes: ThresholdChange[] }) {
  if (changes.length === 0) return <p className="empty">No changes recorded.</p>
  return (
    <>
      {changes.length >= changesShown && (
        <p className="hint">The latest {changesShown} changes, newest first.</p>
      )}
      <ol className="change-list">
        {changes.map((c, i) => {
          const window = c.window_seconds > 0 ? ` (${describeWindow(c.window_seconds)})` : ''
          const name = `${ruleName(c)}${window}`
          const before = describeBounds(c.metric, c.old_min, c.old_max)
          const after = describeBounds(c.metric, c.new_min, c.new_max)
          const who = c.changed_by_email || c.changed_by
          return (
            <li key={`${c.changed_at}:${i}`}>
              <time dateTime={c.changed_at}>{new Date(c.changed_at).toLocaleString()}</time>: {who}{' '}
              ({c.changed_by_role}){' '}
              {c.action === 'set'
                ? `set ${name} to alert ${after}, from ${before}`
                : `reset ${name} to the default, ${after}, from ${before}`}
              .
            </li>
          )
        })}
      </ol>
    </>
  )
}
