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
 * A patient's alert rules: the defaults, and the patient's own overrides of
 * them, which clinicians can set and reset here after confirming. Every
 * change is audited by the API, and listed under the rules. `onChanged` is
 * called after each saved change, so other parts of the page can refresh.
 */
export function ThresholdsSection({
  patientId,
  onChanged,
}: {
  patientId: string
  onChanged(): void
}) {
  const canEdit = useStaff().role === 'clinician'
  const rules = useApi(`rules:${patientId}`, (client, signal) =>
    unwrap(
      client.GET('/v1/patients/{id}/thresholds', { params: { path: { id: patientId } }, signal }),
    ).then((r) => {
      // Checked here, so a bad reply shows as an error rather than breaking the page.
      if (!Array.isArray(r?.thresholds))
        throw new Error('Unusable thresholds reply: bad thresholds')
      return r.thresholds.filter(isRule)
    }),
  )
  const defaults = useApi('threshold-defaults', (client, signal) =>
    unwrap(client.GET('/v1/thresholds/defaults', { signal })).then((r) => {
      if (!Array.isArray(r?.thresholds)) throw new Error('Unusable defaults reply: bad thresholds')
      return r.thresholds.filter(isRule)
    }),
  )
  const changes = useApi(`threshold-changes:${patientId}`, (client, signal) =>
    unwrap(
      client.GET('/v1/patients/{id}/thresholds/changes', {
        params: { path: { id: patientId }, query: { limit: changesShown } },
        signal,
      }),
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
    changes.reload()
    onChanged()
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
      onChanged()
    }
    // Two rules with the same metric and severity are told apart by window.
    const counts = new Map<string, number>()
    for (const t of shown) {
      const key = `${t.metric}:${t.severity}`
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    list =
      shown.length === 0 ? (
        <p className="empty">No alert rules apply to this patient.</p>
      ) : (
        <ul className="rule-list">
          {shown.map((t) => {
            const edit = editability(t, defaults)
            return (
              <RuleItem
                key={ruleId(t)}
                patientId={patientId}
                rule={t}
                name={
                  counts.get(`${t.metric}:${t.severity}`)! > 1
                    ? `${ruleName(t)}, ${describeWindow(t.window_seconds)}`
                    : ruleName(t)
                }
                fallback={edit.fallback}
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

  return (
    <section aria-labelledby="thresholds-title">
      <h2 id="thresholds-title">Alert thresholds</h2>
      <p className="hint">
        {canEdit
          ? 'Changes apply within a few seconds, and are recorded with your name.'
          : 'Only clinicians can change alert thresholds.'}{' '}
        Defaults apply to every patient; an override replaces one for this patient only.
      </p>
      {/* Always present, so a new message is announced. */}
      <div role="status">{notice && <p className="notice">{notice}</p>}</div>
      {!base && rules.status === 'loading' && <p className="status">Loading alert thresholds…</p>}
      {rules.status === 'error' && (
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
 * Whether a rule can be changed here. The API finds an override by metric
 * and severity alone, at the window of the one default rule with those: so
 * a rule can be changed only if that default exists, is the only one, and
 * has its window. Otherwise a change would land on a different rule than the
 * one shown, or fail. `fallback` is that default; `note` says why not.
 */
function editability(
  rule: Threshold,
  defaults: { status: 'loading' } | { status: 'error' } | { status: 'success'; data: Threshold[] },
): { ok: boolean; fallback: Threshold | null | undefined; note: string } {
  if (defaults.status === 'loading') return { ok: false, fallback: undefined, note: '' }
  if (defaults.status === 'error') {
    return {
      ok: false,
      fallback: undefined,
      note: 'It can be changed once the default rules have loaded.',
    }
  }
  const same = defaults.data.filter((d) => d.metric === rule.metric && d.severity === rule.severity)
  const match = same.find((d) => d.window_seconds === rule.window_seconds) ?? null
  if (same.length !== 1 || !match) {
    return {
      ok: false,
      fallback: match,
      note: "It can't be changed here: it doesn't match a single default rule.",
    }
  }
  return { ok: true, fallback: match, note: '' }
}

type Mode =
  | { kind: 'view'; focus: boolean }
  | { kind: 'edit'; minText: string; maxText: string; error: string }
  | {
      kind: 'confirm-set'
      minText: string
      maxText: string
      min: number | null
      max: number | null
    }
  | { kind: 'confirm-reset' }

function RuleItem({
  patientId,
  rule,
  name,
  fallback,
  editable,
  lockNote,
  onStart,
  onSaved,
  onUncertain,
}: {
  patientId: string
  rule: Threshold
  /** The rule's name, with its window if another rule shares its metric and severity. */
  name: string
  /** The default this rule's override replaces: null if there's none, undefined if not known. */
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

  function startEditing() {
    onStart()
    setSaveError(null)
    setMode({
      kind: 'edit',
      minText: rule.min_value === null ? '' : String(rule.min_value),
      maxText: rule.max_value === null ? '' : String(rule.max_value),
      error: '',
    })
  }

  function review(event: FormEvent) {
    event.preventDefault()
    if (mode.kind !== 'edit') return
    const parsed = parseBounds(rule.metric, mode.minText, mode.maxText)
    if (!parsed.ok) {
      setMode({ ...mode, error: parsed.message })
    } else if (parsed.min === rule.min_value && parsed.max === rule.max_value) {
      setMode({ ...mode, error: `That's already in force: alerts ${current}.` })
    } else {
      setSaveError(null)
      setMode({
        kind: 'confirm-set',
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
    const path = { id: patientId, metric: rule.metric, severity: rule.severity }
    try {
      const reply =
        mode.kind === 'confirm-set'
          ? await unwrap(
              client.PUT('/v1/patients/{id}/thresholds/{metric}/{severity}', {
                params: { path },
                body: { min_value: mode.min, max_value: mode.max },
              }),
            )
          : await unwrap(
              client.DELETE('/v1/patients/{id}/thresholds/{metric}/{severity}', {
                params: { path },
              }),
            )
      const next = isRule(reply) && ruleId(reply) === ruleId(rule) ? reply : null
      const now = next ? describeBounds(next.metric, next.min_value, next.max_value) : null
      onSaved(
        next,
        reset
          ? `Reset: ${name} is back to the default${now ? `, alerting ${now}` : ''}.`
          : `Saved: ${name} now alerts ${now ?? 'with the new bounds'}.`,
      )
      setMode({ kind: 'view', focus: true })
    } catch (error) {
      const failure = describeSaveError(error, reset)
      setSaveError({ message: failure.message, signOut: failure.signOut })
      if (failure.reload) {
        // The rules shown may not be the ones in force: show those instead,
        // rather than ask to confirm a change from bounds that aren't.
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
        {rule.source === 'override'
          ? `This patient's own setting. ${describeDefault(fallback)}`
          : 'The default.'}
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
          >
            Edit
          </button>
          {rule.source === 'override' && (
            <button
              type="button"
              className="secondary"
              onClick={() => {
                onStart()
                setSaveError(null)
                setMode({ kind: 'confirm-reset' })
              }}
              aria-label={`Reset ${name} to the default`}
            >
              Reset to default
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
              ? `Change ${name} from alerting ${current} to alerting ${describeBounds(rule.metric, mode.min, mode.max)}?`
              : fallback
                ? `Reset ${name} to the default, alerting ${describeBounds(fallback.metric, fallback.min_value, fallback.max_value)}?`
                : `Reset ${name} to the default?`}{' '}
            It applies within a few seconds.
            {mode.kind === 'confirm-set' && rule.min_value !== null && mode.min === null && (
              <strong>
                {' '}
                It will no longer raise a {rule.severity} alert on low {noun}.
              </strong>
            )}
            {mode.kind === 'confirm-set' && rule.max_value !== null && mode.max === null && (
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
                  ? { kind: 'edit', minText: mode.minText, maxText: mode.maxText, error: '' }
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

function describeDefault(fallback: Threshold | null | undefined): string {
  if (fallback === undefined) return ''
  if (fallback === null) return 'There is no default rule for it.'
  return `The default alerts ${describeBounds(fallback.metric, fallback.min_value, fallback.max_value)}.`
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
            ? 'There was no override to reset: someone may have reset it already. The rules in force are shown again.'
            : 'The patient is no longer in PulseSync.',
          reload: reset,
          signOut: false,
        }
      case 502:
      case 504:
        // From the gateway: the API may have saved the change before it gave up.
        return { message: uncertain, reload: true, signOut: false }
      case 409:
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
