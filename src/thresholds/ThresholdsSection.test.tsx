import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { emptyHistoryRoutes, flushEffects, json, nurse, renderApp } from '../test/helpers'

const patient = { id: 'p1', display_name: 'Ada', ward: 'ICU', device_ids: ['d1'] }
const at = '2026-11-10T00:00:00Z'
const hrCriticalDefault = {
  metric: 'heart_rate',
  severity: 'critical',
  min_value: 40,
  max_value: 150,
  window_seconds: 0,
  source: 'default',
  updated_at: at,
}
const hrWarningDefault = {
  ...hrCriticalDefault,
  severity: 'warning',
  min_value: 50,
  max_value: 120,
  window_seconds: 30,
}
const spo2CriticalDefault = {
  ...hrCriticalDefault,
  metric: 'spo2',
  min_value: 90,
  max_value: null,
}
// As the API sends it: microseconds and an offset, which must go back unchanged.
const overrideAt = '2026-11-12T10:30:00.123456+01:00'
const hrCriticalOverride = {
  ...hrCriticalDefault,
  min_value: 45,
  source: 'override',
  updated_at: overrideAt,
}
const change = {
  metric: 'heart_rate',
  severity: 'critical',
  window_seconds: 0,
  action: 'set',
  old_min: 40,
  old_max: 150,
  new_min: 45,
  new_max: 150,
  changed_by: 'uid-dr',
  changed_by_email: 'dr@example.com',
  changed_by_role: 'clinician',
  changed_at: '2026-11-12T09:30:00Z',
}

function routes(overrides = {}) {
  return {
    ...emptyHistoryRoutes('p1', 'ICU'),
    'GET /v1/patients/p1': () => json(patient),
    // Out of display order, as the API needn't sort them.
    'GET /v1/patients/p1/thresholds': () =>
      json({ thresholds: [spo2CriticalDefault, hrWarningDefault, hrCriticalOverride] }),
    'GET /v1/thresholds/defaults': () =>
      json({ thresholds: [hrCriticalDefault, hrWarningDefault, spo2CriticalDefault] }),
    // The patient's ward has no defaults of its own.
    'GET /v1/wards/ICU/thresholds': () =>
      json({ thresholds: [hrCriticalDefault, hrWarningDefault, spo2CriticalDefault] }),
    'GET /v1/patients/p1/thresholds/changes': () => json({ changes: [change] }),
    ...overrides,
  }
}

const viewer = {
  'GET /v1/me': () => json({ uid: nurse.uid, email: nurse.email, role: 'viewer' }),
}

async function section() {
  return screen.findByRole('region', { name: 'Alert thresholds' })
}

/** A rule's list item, by its heading. */
async function rule(name: string) {
  const heading = await within(await section()).findByRole('heading', { name })
  return heading.closest('li')!
}

/** A vital's chart caption, which says the rules it draws. */
async function chartCaption(title: string) {
  const figure = await screen.findByRole('figure', { name: title })
  return figure.querySelector('figcaption')!
}

function calls(fetch: ReturnType<typeof renderApp>['fetch'], method: string, path: string) {
  return fetch.mock.calls
    .map(([r]) => r)
    .filter((r) => r.method === method && new URL(r.url).pathname === path)
}

describe('alert thresholds', () => {
  it('lists the rules in force, saying which are overrides and what they replace', async () => {
    renderApp({ path: '/patients/p1', routes: routes() })
    await rule('Heart rate critical')

    const names = within(await section())
      .getAllByRole('heading', { level: 3 })
      .map((h) => h.textContent)
    expect(names).toEqual([
      'Heart rate critical',
      'Heart rate warning',
      'SpO₂ critical',
      'Recent changes',
    ])
    const hr = await rule('Heart rate critical')
    expect(hr).toHaveTextContent('Alerts below 45 or above 150 bpm (instant).')
    expect(hr).toHaveTextContent(
      "This patient's own setting. The default alerts below 40 or above 150 bpm.",
    )
    expect(await rule('Heart rate warning')).toHaveTextContent(
      'Alerts below 50 or above 120 bpm (30 s average).The default.',
    )
    expect(await rule('SpO₂ critical')).toHaveTextContent('Alerts below 90 %')
  })

  it('lists who changed what, and when', async () => {
    renderApp({ path: '/patients/p1', routes: routes() })
    const changes = await within(await section()).findByText(/dr@example\.com/)
    expect(changes).toHaveTextContent(
      'dr@example.com (clinician) set Heart rate critical to alert below 45 or above 150 bpm, from below 40 or above 150 bpm.',
    )
    expect(within(changes).getByText(new Date(change.changed_at).toLocaleString())).toHaveAttribute(
      'datetime',
      change.changed_at,
    )
  })

  it('is read-only for viewers', async () => {
    renderApp({ path: '/patients/p1', routes: routes(viewer) })
    await rule('Heart rate critical')
    expect(await section()).toHaveTextContent('Only clinicians can change alert thresholds.')
    expect(within(await section()).queryByRole('button')).not.toBeInTheDocument()
  })

  it('changes a rule after confirming, then shows it and the change everywhere', async () => {
    let saved: unknown
    let hrNow = hrCriticalOverride
    const { fetch } = renderApp({
      path: '/patients/p1',
      routes: routes({
        'GET /v1/patients/p1/thresholds': () =>
          json({ thresholds: [spo2CriticalDefault, hrWarningDefault, hrNow] }),
        'PUT /v1/patients/p1/thresholds/heart_rate/critical': async (request: Request) => {
          saved = await request.json()
          hrNow = { ...hrCriticalOverride, min_value: 35 }
          return json(hrNow)
        },
      }),
    })
    const hr = await rule('Heart rate critical')
    await userEvent.click(within(hr).getByRole('button', { name: 'Edit Heart rate critical' }))

    const below = within(hr).getByLabelText('Alert below (bpm)')
    expect(below).toHaveValue('45')
    expect(below).toHaveFocus()
    expect(within(hr).getByLabelText('Alert above (bpm)')).toHaveValue('150')
    await userEvent.clear(below)
    await userEvent.type(below, '35')
    await userEvent.click(within(hr).getByRole('button', { name: 'Review change' }))

    const question = within(hr).getByText(/^Change Heart rate critical/)
    expect(question).toHaveTextContent(
      'Change Heart rate critical from alerting below 45 or above 150 bpm to alerting below 35 or above 150 bpm? It applies within a few seconds.',
    )
    expect(question).toHaveFocus()
    expect(calls(fetch, 'PUT', '/v1/patients/p1/thresholds/heart_rate/critical')).toHaveLength(0)
    const rulesLoads = calls(fetch, 'GET', '/v1/patients/p1/thresholds').length
    await userEvent.click(within(hr).getByRole('button', { name: 'Save change' }))

    expect(await within(await section()).findByRole('status')).toHaveTextContent(
      'Saved: Heart rate critical now alerts below 35 or above 150 bpm.',
    )
    // Conditional on the rule it was confirmed from, its updated_at as received.
    expect(saved).toEqual({
      min_value: 35,
      max_value: 150,
      expected_min: 45,
      expected_max: 150,
      expected_updated_at: overrideAt,
    })
    expect(hr).toHaveTextContent('Alerts below 35 or above 150 bpm (instant).')
    expect(within(hr).getByRole('button', { name: 'Edit Heart rate critical' })).toHaveFocus()
    // The change list loads again, and so do the rules, once for this list and the charts.
    await waitFor(() =>
      expect(calls(fetch, 'GET', '/v1/patients/p1/thresholds/changes')).toHaveLength(2),
    )
    await waitFor(() =>
      expect(calls(fetch, 'GET', '/v1/patients/p1/thresholds')).toHaveLength(rulesLoads + 1),
    )
  })

  it('loads the rules once, for this list and the charts both', async () => {
    const { fetch } = renderApp({ path: '/patients/p1', routes: routes() })
    await rule('Heart rate critical')
    expect(await chartCaption('Heart rate')).toHaveTextContent(
      'Alerts now: warning below 50 or above 120 bpm (30 s average); critical below 45 or above 150 bpm.',
    )
    await flushEffects(() => false)
    expect(calls(fetch, 'GET', '/v1/patients/p1/thresholds')).toHaveLength(1)
  })

  it('keeps the charts’ rules after a change until the new ones load', async () => {
    let hrNow = hrCriticalOverride
    let answerReload: (() => void) | null = null
    let loads = 0
    renderApp({
      path: '/patients/p1',
      routes: routes({
        'GET /v1/patients/p1/thresholds': () => {
          const reply = () => json({ thresholds: [spo2CriticalDefault, hrWarningDefault, hrNow] })
          // The reload after the save waits to be answered.
          if (loads++ === 0) return reply()
          return new Promise<Response>((resolve) => (answerReload = () => resolve(reply())))
        },
        'PUT /v1/patients/p1/thresholds/heart_rate/critical': () => {
          hrNow = { ...hrCriticalOverride, min_value: 35 }
          return json(hrNow)
        },
      }),
    })
    const hr = await rule('Heart rate critical')
    expect(await chartCaption('Heart rate')).toHaveTextContent('critical below 45 or above 150 bpm')
    await changeBelow(hr, '35')
    await userEvent.click(within(hr).getByRole('button', { name: 'Save change' }))
    await waitFor(() => expect(answerReload).not.toBeNull())
    await flushEffects(() => false)

    expect(await chartCaption('Heart rate')).toHaveTextContent('critical below 45 or above 150 bpm')
    await act(async () => answerReload!())
    await waitFor(async () =>
      expect(await chartCaption('Heart rate')).toHaveTextContent(
        'critical below 35 or above 150 bpm',
      ),
    )
  })

  it('draws no rules on the charts once they’ve failed to load again, even while retried', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let answerRetry: (() => void) | null = null
    let loads = 0
    renderApp({
      path: '/patients/p1',
      routes: routes({
        'GET /v1/patients/p1/thresholds': () => {
          const reply = () =>
            json({ thresholds: [spo2CriticalDefault, hrWarningDefault, hrCriticalOverride] })
          loads++
          if (loads === 1) return reply()
          // The reload after the save fails; the charts' retry waits to be answered.
          if (loads === 2) return json({ error: 'internal', message: 'x' }, 500)
          return new Promise<Response>((resolve) => (answerRetry = () => resolve(reply())))
        },
        'PUT /v1/patients/p1/thresholds/heart_rate/critical': () =>
          json({ ...hrCriticalOverride, min_value: 35 }),
      }),
    })
    const hr = await rule('Heart rate critical')
    expect(await chartCaption('Heart rate')).toHaveTextContent('Alerts now')
    await changeBelow(hr, '35')
    await userEvent.click(within(hr).getByRole('button', { name: 'Save change' }))
    const vitals = screen.getByRole('region', { name: 'Vitals' })
    await userEvent.click(await within(vitals).findByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(answerRetry).not.toBeNull())
    await flushEffects(() => false)

    expect(await chartCaption('Heart rate')).not.toHaveTextContent('Alerts now')
    await act(async () => answerRetry!())
    await waitFor(async () =>
      expect(await chartCaption('Heart rate')).toHaveTextContent(
        'critical below 45 or above 150 bpm',
      ),
    )
  })

  it('goes back to the edit, or cancels it, without saving', async () => {
    const { fetch } = renderApp({ path: '/patients/p1', routes: routes() })
    const hr = await rule('Heart rate critical')
    await userEvent.click(within(hr).getByRole('button', { name: 'Edit Heart rate critical' }))
    const above = within(hr).getByLabelText('Alert above (bpm)')
    await userEvent.clear(above)
    await userEvent.type(above, '160')
    await userEvent.click(within(hr).getByRole('button', { name: 'Review change' }))
    await userEvent.click(within(hr).getByRole('button', { name: 'Back' }))

    expect(within(hr).getByLabelText('Alert above (bpm)')).toHaveValue('160')
    await userEvent.click(within(hr).getByRole('button', { name: 'Cancel' }))
    expect(within(hr).queryByLabelText('Alert above (bpm)')).not.toBeInTheDocument()
    expect(within(hr).getByRole('button', { name: 'Edit Heart rate critical' })).toHaveFocus()
    expect(hr).toHaveTextContent('Alerts below 45 or above 150 bpm')
    expect(calls(fetch, 'PUT', '/v1/patients/p1/thresholds/heart_rate/critical')).toHaveLength(0)
  })

  it.each([
    ['', '', 'Set at least one bound: a rule with neither never alerts.'],
    ['abc', '150', 'Alert below must be a number, like 40 or 37.5.'],
    ['1e2', '150', 'Alert below must be a number, like 40 or 37.5.'],
    ['40', '301', 'Alert above must be from 0 to 300 bpm.'],
    ['-1', '150', 'Alert below must be from 0 to 300 bpm.'],
    ['150', '150', 'Alert below must be less than alert above.'],
    ['45', '150', "That's already in force: alerts below 45 or above 150 bpm."],
  ])('says what’s wrong with %j and %j, and sends nothing', async (min, max, message) => {
    const { fetch } = renderApp({ path: '/patients/p1', routes: routes() })
    const hr = await rule('Heart rate critical')
    await userEvent.click(within(hr).getByRole('button', { name: 'Edit Heart rate critical' }))
    const below = within(hr).getByLabelText('Alert below (bpm)')
    const above = within(hr).getByLabelText('Alert above (bpm)')
    await userEvent.clear(below)
    if (min) await userEvent.type(below, min)
    await userEvent.clear(above)
    if (max) await userEvent.type(above, max)
    await userEvent.click(within(hr).getByRole('button', { name: 'Review change' }))

    expect(within(hr).getByRole('alert')).toHaveTextContent(message)
    expect(below).toHaveAttribute('aria-invalid', 'true')
    expect(within(hr).queryByRole('button', { name: 'Save change' })).not.toBeInTheDocument()
    expect(calls(fetch, 'PUT', '/v1/patients/p1/thresholds/heart_rate/critical')).toHaveLength(0)
  })

  it('allows a bound on one side only, and decimals', async () => {
    let saved: unknown
    renderApp({
      path: '/patients/p1',
      routes: routes({
        'PUT /v1/patients/p1/thresholds/spo2/critical': async (request: Request) => {
          saved = await request.json()
          return json({ ...spo2CriticalDefault, min_value: 91.5, source: 'override' })
        },
      }),
    })
    const spo2 = await rule('SpO₂ critical')
    await userEvent.click(within(spo2).getByRole('button', { name: 'Edit SpO₂ critical' }))
    const below = within(spo2).getByLabelText('Alert below (%)')
    expect(within(spo2).getByLabelText('Alert above (%)')).toHaveValue('')
    await userEvent.clear(below)
    await userEvent.type(below, ' 91,5 ')
    await userEvent.click(within(spo2).getByRole('button', { name: 'Review change' }))
    await userEvent.click(within(spo2).getByRole('button', { name: 'Save change' }))

    await waitFor(() =>
      expect(saved).toEqual({
        min_value: 91.5,
        max_value: null,
        expected_min: 90,
        expected_max: null,
        expected_updated_at: at,
      }),
    )
    expect(await within(await section()).findByRole('status')).toHaveTextContent(
      'Saved: SpO₂ critical now alerts below 91.5 %.',
    )
  })

  it('resets an override to the default after confirming', async () => {
    let hrNow = hrCriticalOverride
    const { fetch } = renderApp({
      path: '/patients/p1',
      routes: routes({
        'GET /v1/patients/p1/thresholds': () =>
          json({ thresholds: [spo2CriticalDefault, hrWarningDefault, hrNow] }),
        'DELETE /v1/patients/p1/thresholds/heart_rate/critical': () => {
          hrNow = hrCriticalDefault
          return json(hrNow)
        },
      }),
    })
    const hr = await rule('Heart rate critical')
    expect(
      within(await rule('Heart rate warning')).queryByRole('button', { name: /^Reset/ }),
    ).not.toBeInTheDocument()
    await userEvent.click(
      within(hr).getByRole('button', { name: 'Reset Heart rate critical to the default' }),
    )
    expect(within(hr).getByText(/^Reset Heart rate critical/)).toHaveTextContent(
      'Reset Heart rate critical to the default, alerting below 40 or above 150 bpm? It applies within a few seconds.',
    )
    await userEvent.click(within(hr).getByRole('button', { name: 'Reset' }))

    expect(await within(await section()).findByRole('status')).toHaveTextContent(
      'Reset: Heart rate critical is back to the default, alerting below 40 or above 150 bpm.',
    )
    expect(hr).toHaveTextContent('Alerts below 40 or above 150 bpm (instant).The default.')
    const deletes = calls(fetch, 'DELETE', '/v1/patients/p1/thresholds/heart_rate/critical')
    expect(deletes).toHaveLength(1)
    // Conditional on the override it was confirmed from, percent-encoded (+ as %2B).
    expect(new URL(deletes[0].url).search).toBe(
      '?expected_min=45&expected_max=150&expected_updated_at=2026-11-12T10%3A30%3A00.123456%2B01%3A00',
    )
  })

  it('reloads the rules after a stale_threshold, and has the change made again from them', async () => {
    let hrNow = hrCriticalOverride
    const saved: unknown[] = []
    const { fetch } = renderApp({
      path: '/patients/p1',
      routes: routes({
        'GET /v1/patients/p1/thresholds': () =>
          json({ thresholds: [spo2CriticalDefault, hrWarningDefault, hrNow] }),
        'PUT /v1/patients/p1/thresholds/heart_rate/critical': async (request: Request) => {
          const body = (await request.json()) as { expected_max: number }
          saved.push(body)
          if (body.expected_max === 150) {
            // Another clinician changed the other bound after this page loaded it.
            hrNow = { ...hrCriticalOverride, max_value: 140, updated_at: '2026-11-12T11:00:00Z' }
            return json(
              {
                error: 'stale_threshold',
                message:
                  'this rule has changed since it was loaded: it now alerts below 45 and above 140. Load it again, and check the change, before saving it',
              },
              409,
            )
          }
          hrNow = { ...hrNow, min_value: 35 }
          return json(hrNow)
        },
      }),
    })
    const hr = await rule('Heart rate critical')
    await changeBelow(hr, '35')
    const loads = calls(fetch, 'GET', '/v1/patients/p1/thresholds').length
    await userEvent.click(within(hr).getByRole('button', { name: 'Save change' }))

    expect(await within(hr).findByRole('alert')).toHaveTextContent(
      "Couldn't save the change. The server said: this rule has changed since it was loaded: it now alerts below 45 and above 140. Load it again, and check the change, before saving it. The rules in force are shown again.",
    )
    await waitFor(() =>
      expect(calls(fetch, 'GET', '/v1/patients/p1/thresholds').length).toBeGreaterThan(loads),
    )
    await waitFor(() => expect(hr).toHaveTextContent('Alerts below 45 or above 140 bpm'))
    // Back to the rule, not a form holding the other bound as it was before.
    expect(within(hr).queryByLabelText('Alert above (bpm)')).not.toBeInTheDocument()
    // Shown once the defaults have loaded again too.
    expect(
      await within(hr).findByRole('button', { name: 'Edit Heart rate critical' }),
    ).toHaveFocus()
    expect(saved).toHaveLength(1)

    await changeBelow(hr, '35')
    expect(within(hr).getByText(/^Change Heart rate critical/)).toHaveTextContent(
      'Change Heart rate critical from alerting below 45 or above 140 bpm to alerting below 35 or above 140 bpm?',
    )
    await userEvent.click(within(hr).getByRole('button', { name: 'Save change' }))
    expect(await within(await section()).findByRole('status')).toHaveTextContent(
      'Saved: Heart rate critical now alerts below 35 or above 140 bpm.',
    )
    expect(saved[1]).toMatchObject({
      min_value: 35,
      max_value: 140,
      expected_min: 45,
      expected_max: 140,
      expected_updated_at: '2026-11-12T11:00:00Z',
    })
  })

  it('reloads the rules after a stale_threshold on a reset, and says no bound as null', async () => {
    const spo2Override = { ...spo2CriticalDefault, min_value: 88, source: 'override' }
    let spo2Now = spo2Override
    const { fetch } = renderApp({
      path: '/patients/p1',
      routes: routes({
        'GET /v1/patients/p1/thresholds': () =>
          json({ thresholds: [spo2Now, hrWarningDefault, hrCriticalOverride] }),
        'DELETE /v1/patients/p1/thresholds/spo2/critical': () => {
          spo2Now = { ...spo2Override, min_value: 85, updated_at: '2026-11-12T11:00:00Z' }
          return json({ error: 'stale_threshold', message: 'it changed' }, 409)
        },
      }),
    })
    const spo2 = await rule('SpO₂ critical')
    await userEvent.click(
      within(spo2).getByRole('button', { name: 'Reset SpO₂ critical to the default' }),
    )
    await userEvent.click(within(spo2).getByRole('button', { name: 'Reset' }))

    expect(await within(spo2).findByRole('alert')).toHaveTextContent(
      "Couldn't save the change. The server said: it changed. The rules in force are shown again.",
    )
    await waitFor(() => expect(spo2).toHaveTextContent('Alerts below 85'))
    expect(within(spo2).queryByRole('button', { name: 'Reset' })).not.toBeInTheDocument()
    const deletes = calls(fetch, 'DELETE', '/v1/patients/p1/thresholds/spo2/critical')
    expect(Object.fromEntries(new URL(deletes[0].url).searchParams)).toEqual({
      expected_min: '88',
      expected_max: 'null',
      expected_updated_at: at,
    })
  })

  it('confirms against the rule as it was when the confirmation opened, through a reload', async () => {
    let hrNow = hrCriticalOverride
    let saved: unknown
    renderApp({
      path: '/patients/p1',
      routes: routes({
        'GET /v1/patients/p1/thresholds': () =>
          json({ thresholds: [spo2CriticalDefault, hrWarningDefault, hrNow] }),
        'PUT /v1/patients/p1/thresholds/heart_rate/critical': async (request: Request) => {
          saved = await request.json()
          return json({ error: 'stale_threshold', message: 'it changed' }, 409)
        },
        // Another rule's save that may or may not have happened: everything loads again.
        'PUT /v1/patients/p1/thresholds/heart_rate/warning': () => {
          hrNow = { ...hrCriticalOverride, min_value: 50, updated_at: '2026-11-12T11:00:00Z' }
          return json({ error: 'x', message: 'x' }, 504)
        },
      }),
    })
    const hr = await rule('Heart rate critical')
    await changeBelow(hr, '35')
    const question =
      'Change Heart rate critical from alerting below 45 or above 150 bpm to alerting below 35 or above 150 bpm?'
    expect(within(hr).getByText(/^Change Heart rate critical/)).toHaveTextContent(question)

    const warning = await rule('Heart rate warning')
    await userEvent.click(within(warning).getByRole('button', { name: 'Edit Heart rate warning' }))
    const above = within(warning).getByLabelText('Alert above (bpm)')
    await userEvent.clear(above)
    await userEvent.type(above, '125')
    await userEvent.click(within(warning).getByRole('button', { name: 'Review change' }))
    await userEvent.click(within(warning).getByRole('button', { name: 'Save change' }))
    await waitFor(() => expect(hr).toHaveTextContent('Alerts below 50 or above 150 bpm'))

    // The question, and what the API is told, are still the rule it was opened on.
    expect(within(hr).getByText(/^Change Heart rate critical/)).toHaveTextContent(question)
    await userEvent.click(within(hr).getByRole('button', { name: 'Save change' }))
    await waitFor(() =>
      expect(saved).toMatchObject({ expected_min: 45, expected_updated_at: overrideAt }),
    )
  })

  it('confirms an edit against the rule its form was filled from, through a reload', async () => {
    let hrNow = hrCriticalOverride
    let saved: unknown
    renderApp({
      path: '/patients/p1',
      routes: routes({
        'GET /v1/patients/p1/thresholds': () =>
          json({ thresholds: [spo2CriticalDefault, hrWarningDefault, hrNow] }),
        'PUT /v1/patients/p1/thresholds/heart_rate/critical': async (request: Request) => {
          saved = await request.json()
          return json({ error: 'stale_threshold', message: 'it changed' }, 409)
        },
        // Another rule's save that may or may not have happened: everything loads again.
        'PUT /v1/patients/p1/thresholds/heart_rate/warning': () => {
          hrNow = { ...hrCriticalOverride, max_value: 140, updated_at: '2026-11-12T11:00:00Z' }
          return json({ error: 'x', message: 'x' }, 504)
        },
      }),
    })
    const hr = await rule('Heart rate critical')
    await userEvent.click(within(hr).getByRole('button', { name: 'Edit Heart rate critical' }))
    const below = within(hr).getByLabelText('Alert below (bpm)')
    await userEvent.clear(below)
    await userEvent.type(below, '35')

    const warning = await rule('Heart rate warning')
    await userEvent.click(within(warning).getByRole('button', { name: 'Edit Heart rate warning' }))
    const above = within(warning).getByLabelText('Alert above (bpm)')
    await userEvent.clear(above)
    await userEvent.type(above, '125')
    await userEvent.click(within(warning).getByRole('button', { name: 'Review change' }))
    await userEvent.click(within(warning).getByRole('button', { name: 'Save change' }))
    await waitFor(() => expect(hr).toHaveTextContent('Alerts below 45 or above 140 bpm'))

    // The form's "above 150" came from the rule replaced: the API is told so, and refuses.
    await userEvent.click(within(hr).getByRole('button', { name: 'Review change' }))
    expect(within(hr).getByText(/^Change Heart rate critical/)).toHaveTextContent(
      'Change Heart rate critical from alerting below 45 or above 150 bpm to alerting below 35 or above 150 bpm?',
    )
    await userEvent.click(within(hr).getByRole('button', { name: 'Save change' }))
    await waitFor(() =>
      expect(saved).toMatchObject({
        max_value: 150,
        expected_max: 150,
        expected_updated_at: overrideAt,
      }),
    )
  })

  it("moves focus to a rule's Edit button only once, not again when the rules reload", async () => {
    let hrNow = hrCriticalOverride
    renderApp({
      path: '/patients/p1',
      routes: routes({
        'GET /v1/patients/p1/thresholds': () =>
          json({ thresholds: [spo2CriticalDefault, hrWarningDefault, hrNow] }),
        'PUT /v1/patients/p1/thresholds/heart_rate/warning': async (request: Request) =>
          json({ ...hrWarningDefault, ...((await request.json()) as object), source: 'override' }),
        'PUT /v1/patients/p1/thresholds/heart_rate/critical': () => {
          hrNow = { ...hrCriticalOverride, max_value: 140, updated_at: '2026-11-12T11:00:00Z' }
          return json({ error: 'stale_threshold', message: 'it changed' }, 409)
        },
      }),
    })
    // Saved first, so its Edit button takes focus.
    const warning = await rule('Heart rate warning')
    await userEvent.click(within(warning).getByRole('button', { name: 'Edit Heart rate warning' }))
    const above = within(warning).getByLabelText('Alert above (bpm)')
    await userEvent.clear(above)
    await userEvent.type(above, '125')
    await userEvent.click(within(warning).getByRole('button', { name: 'Review change' }))
    await userEvent.click(within(warning).getByRole('button', { name: 'Save change' }))
    expect(
      await within(warning).findByRole('button', { name: 'Edit Heart rate warning' }),
    ).toHaveFocus()

    const hr = await rule('Heart rate critical')
    await changeBelow(hr, '35')
    await userEvent.click(within(hr).getByRole('button', { name: 'Save change' }))
    await waitFor(() => expect(hr).toHaveTextContent('Alerts below 45 or above 140 bpm'))
    expect(
      await within(hr).findByRole('button', { name: 'Edit Heart rate critical' }),
    ).toHaveFocus()
    expect(
      await within(warning).findByRole('button', { name: 'Edit Heart rate warning' }),
    ).not.toHaveFocus()
  })

  it.each([
    [
      json(
        { error: 'invalid_threshold', message: 'bounds for heart_rate must be from 0 to 300' },
        400,
      ),
      'The server said: bounds for heart_rate must be from 0 to 300.',
    ],
    [
      json({ error: 'forbidden', message: 'x' }, 403),
      'Only clinicians on the staff list can change thresholds.',
    ],
    [
      json({ error: 'internal', message: 'x' }, 500),
      "The server couldn't handle the request (500).",
    ],
  ])('says why a save failed, and lets the user try again: %#', async (reply, message) => {
    let replies = 0
    renderApp({
      path: '/patients/p1',
      routes: routes({
        'PUT /v1/patients/p1/thresholds/heart_rate/critical': () =>
          replies++ === 0 ? reply : json({ ...hrCriticalOverride, min_value: 35 }),
      }),
    })
    const hr = await rule('Heart rate critical')
    await userEvent.click(within(hr).getByRole('button', { name: 'Edit Heart rate critical' }))
    const below = within(hr).getByLabelText('Alert below (bpm)')
    await userEvent.clear(below)
    await userEvent.type(below, '35')
    await userEvent.click(within(hr).getByRole('button', { name: 'Review change' }))
    await userEvent.click(within(hr).getByRole('button', { name: 'Save change' }))

    expect(await within(hr).findByRole('alert')).toHaveTextContent(
      `Couldn't save the change. ${message}`,
    )
    expect(hr).toHaveTextContent('Alerts below 45 or above 150 bpm')
    await userEvent.click(within(hr).getByRole('button', { name: 'Save change' }))
    expect(await within(await section()).findByRole('status')).toHaveTextContent('Saved')
  })

  it('says when there was no override left to reset, and shows the rule in force', async () => {
    let hrNow = hrCriticalOverride
    renderApp({
      path: '/patients/p1',
      routes: routes({
        'GET /v1/patients/p1/thresholds': () =>
          json({ thresholds: [spo2CriticalDefault, hrWarningDefault, hrNow] }),
        'DELETE /v1/patients/p1/thresholds/heart_rate/critical': () => {
          // Someone else reset it first.
          hrNow = hrCriticalDefault
          return json({ error: 'not_found', message: 'x' }, 404)
        },
      }),
    })
    const hr = await rule('Heart rate critical')
    await userEvent.click(
      within(hr).getByRole('button', { name: 'Reset Heart rate critical to the default' }),
    )
    await userEvent.click(within(hr).getByRole('button', { name: 'Reset' }))
    expect(await within(hr).findByRole('alert')).toHaveTextContent(
      'There was no override to reset: someone may have reset it already.',
    )
    await waitFor(() => expect(hr).toHaveTextContent('The default.'))
    expect(within(hr).queryByRole('button', { name: 'Reset' })).not.toBeInTheDocument()
    expect(within(hr).getByRole('alert')).toBeInTheDocument()
  })

  it('treats a gateway timeout like no reply: the change may have been saved', async () => {
    const { fetch } = renderApp({
      path: '/patients/p1',
      routes: routes({
        'PUT /v1/patients/p1/thresholds/heart_rate/critical': () =>
          json({ message: 'The upstream server is timing out' }, 504),
      }),
    })
    const hr = await rule('Heart rate critical')
    await changeBelow(hr, '35')
    const loads = calls(fetch, 'GET', '/v1/patients/p1/thresholds').length
    await userEvent.click(within(hr).getByRole('button', { name: 'Save change' }))
    expect(await within(hr).findByRole('alert')).toHaveTextContent(
      'the change may or may not have been saved',
    )
    await waitFor(() =>
      expect(calls(fetch, 'GET', '/v1/patients/p1/thresholds').length).toBeGreaterThan(loads),
    )
  })

  it('offers no change while the rules shown couldn’t be loaded again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let rulesReplies = 0
    renderApp({
      path: '/patients/p1',
      routes: routes({
        // The first, for this list and the charts; then they fail.
        'GET /v1/patients/p1/thresholds': () =>
          rulesReplies++ < 1
            ? json({ thresholds: [spo2CriticalDefault, hrWarningDefault, hrCriticalOverride] })
            : json({ error: 'internal', message: 'x' }, 500),
        'PUT /v1/patients/p1/thresholds/heart_rate/critical': () => {
          throw new TypeError('Failed to fetch')
        },
      }),
    })
    const hr = await rule('Heart rate critical')
    await changeBelow(hr, '35')
    await userEvent.click(within(hr).getByRole('button', { name: 'Save change' }))

    expect(
      await within(await section()).findByText(
        /These are the rules last loaded, and may be out of date/,
      ),
    ).toBeInTheDocument()
    expect(hr).toHaveTextContent('Alerts below 45 or above 150 bpm')
    expect(within(hr).queryByRole('button', { name: /Edit|Reset/ })).not.toBeInTheDocument()
  })

  it('ignores a click on "Save change" while saving', async () => {
    let release!: () => void
    const { fetch } = renderApp({
      path: '/patients/p1',
      routes: routes({
        'PUT /v1/patients/p1/thresholds/heart_rate/critical': () =>
          new Promise<Response>((resolve) => {
            release = () => resolve(json({ ...hrCriticalOverride, min_value: 35 }))
          }),
      }),
    })
    const hr = await rule('Heart rate critical')
    await userEvent.click(within(hr).getByRole('button', { name: 'Edit Heart rate critical' }))
    const below = within(hr).getByLabelText('Alert below (bpm)')
    await userEvent.clear(below)
    await userEvent.type(below, '35')
    await userEvent.click(within(hr).getByRole('button', { name: 'Review change' }))
    await userEvent.click(within(hr).getByRole('button', { name: 'Save change' }))
    const saving = await within(hr).findByRole('button', { name: 'Saving…' })
    expect(saving).toHaveAttribute('aria-disabled', 'true')
    await userEvent.click(saving)
    await userEvent.click(within(hr).getByRole('button', { name: 'Back' }))
    expect(within(hr).getByRole('button', { name: 'Saving…' })).toBeInTheDocument()

    release()
    expect(await within(await section()).findByRole('status')).toHaveTextContent('Saved')
    expect(calls(fetch, 'PUT', '/v1/patients/p1/thresholds/heart_rate/critical')).toHaveLength(1)
  })

  it('leaves out rules and changes it can’t show, and says so for an unusable reply', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    renderApp({
      path: '/patients/p1',
      routes: routes({
        'GET /v1/patients/p1/thresholds/changes': () =>
          json({ changes: [change, { ...change, metric: 'resp_rate' }, null] }),
        'GET /v1/thresholds/defaults': () => json({ rules: [] }),
        'GET /v1/patients/p1/thresholds': () =>
          json({
            thresholds: [
              hrCriticalOverride,
              { ...hrWarningDefault, metric: 'resp_rate' },
              // Without the updated_at a change is conditional on.
              { ...spo2CriticalDefault, updated_at: null },
              null,
            ],
          }),
      }),
    })
    await rule('Heart rate critical')
    expect(within(await section()).getAllByRole('heading', { level: 3 })).toHaveLength(2)
    expect(await within(await section()).findByText(/dr@example\.com/)).toBeInTheDocument()
    expect(within(await section()).getAllByText(/set Heart rate critical/)).toHaveLength(1)
    expect(await within(await section()).findByRole('alert')).toHaveTextContent(
      "Couldn't load the default rules.",
    )
    expect(await rule('Heart rate critical')).toHaveTextContent("This patient's own setting.")
  })

  it('says when no rules apply, and when nothing has been changed', async () => {
    renderApp({
      path: '/patients/p1',
      routes: routes({
        'GET /v1/patients/p1/thresholds': () => json({ thresholds: [] }),
        'GET /v1/patients/p1/thresholds/changes': () => json({ changes: [] }),
      }),
    })
    expect(
      await within(await section()).findByText('No alert rules apply to this patient.'),
    ).toBeInTheDocument()
    expect(await within(await section()).findByText('No changes recorded.')).toBeInTheDocument()
  })

  /** Opens the editor on heart rate critical, sets "Alert below" and confirms. */
  async function changeBelow(hr: HTMLElement, value: string) {
    await userEvent.click(within(hr).getByRole('button', { name: 'Edit Heart rate critical' }))
    const below = within(hr).getByLabelText('Alert below (bpm)')
    await userEvent.clear(below)
    if (value) await userEvent.type(below, value)
    await userEvent.click(within(hr).getByRole('button', { name: 'Review change' }))
  }

  it('shows the rules and defaults in force again after a 409, rather than offer to save over them', async () => {
    let defaultsNow = [hrCriticalDefault, hrWarningDefault, spo2CriticalDefault]
    const { fetch } = renderApp({
      path: '/patients/p1',
      routes: routes({
        'GET /v1/thresholds/defaults': () => json({ thresholds: defaultsNow }),
        'PUT /v1/patients/p1/thresholds/heart_rate/critical': () => {
          // Someone removed the default meanwhile.
          defaultsNow = [hrWarningDefault, spo2CriticalDefault]
          return json(
            {
              error: 'no_default',
              message:
                'there must be exactly one default rule for this metric and severity to override',
            },
            409,
          )
        },
      }),
    })
    const hr = await rule('Heart rate critical')
    await changeBelow(hr, '35')
    const loads = calls(fetch, 'GET', '/v1/patients/p1/thresholds').length
    await userEvent.click(within(hr).getByRole('button', { name: 'Save change' }))

    expect(await within(hr).findByRole('alert')).toHaveTextContent(
      "Couldn't save the change. The server said: there must be exactly one default rule for this metric and severity to override. The rules in force are shown again.",
    )
    expect(within(hr).queryByRole('button', { name: 'Save change' })).not.toBeInTheDocument()
    await waitFor(() =>
      expect(calls(fetch, 'GET', '/v1/patients/p1/thresholds').length).toBeGreaterThan(loads),
    )
    await waitFor(() => expect(hr).toHaveTextContent("It can't be changed here"))
    expect(within(hr).queryByRole('button')).not.toBeInTheDocument()
    // The message stays while everything loads again.
    expect(within(hr).getByRole('alert')).toBeInTheDocument()
  })

  it('says a change may have been saved when no reply came, and loads everything again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { fetch } = renderApp({
      path: '/patients/p1',
      routes: routes({
        'PUT /v1/patients/p1/thresholds/heart_rate/critical': () => {
          throw new TypeError('Failed to fetch')
        },
      }),
    })
    const hr = await rule('Heart rate critical')
    await changeBelow(hr, '35')
    const loads = calls(fetch, 'GET', '/v1/patients/p1/thresholds').length
    await userEvent.click(within(hr).getByRole('button', { name: 'Save change' }))

    expect(await within(hr).findByRole('alert')).toHaveTextContent(
      "Couldn't save the change. The PulseSync API didn't answer, so the change may or may not have been saved.",
    )
    expect(within(hr).queryByRole('button', { name: 'Save change' })).not.toBeInTheDocument()
    // The rules load again, once for this list and the charts, and the changes.
    await waitFor(() =>
      expect(calls(fetch, 'GET', '/v1/patients/p1/thresholds')).toHaveLength(loads + 1),
    )
    await waitFor(() =>
      expect(calls(fetch, 'GET', '/v1/patients/p1/thresholds/changes')).toHaveLength(2),
    )
  })

  it('offers to sign out when the session was rejected', async () => {
    renderApp({
      path: '/patients/p1',
      routes: routes({
        'PUT /v1/patients/p1/thresholds/heart_rate/critical': () =>
          json({ error: 'unauthenticated', message: 'x' }, 401),
      }),
    })
    const hr = await rule('Heart rate critical')
    await changeBelow(hr, '35')
    await userEvent.click(within(hr).getByRole('button', { name: 'Save change' }))
    expect(await within(hr).findByRole('alert')).toHaveTextContent('Your session was rejected.')
    expect(within(hr).getByRole('button', { name: 'Sign out' })).toBeInTheDocument()
  })

  it('loads the rules again when the reply to a save is unusable', async () => {
    const { fetch } = renderApp({
      path: '/patients/p1',
      routes: routes({
        'PUT /v1/patients/p1/thresholds/heart_rate/critical': () => json({ ok: true }),
      }),
    })
    const hr = await rule('Heart rate critical')
    await changeBelow(hr, '35')
    const loads = calls(fetch, 'GET', '/v1/patients/p1/thresholds').length
    await userEvent.click(within(hr).getByRole('button', { name: 'Save change' }))

    expect(await within(await section()).findByRole('status')).toHaveTextContent(
      'Saved: Heart rate critical now alerts with the new bounds.',
    )
    await waitFor(() =>
      expect(calls(fetch, 'GET', '/v1/patients/p1/thresholds')).toHaveLength(loads + 1),
    )
  })

  it('says plainly when a change removes a bound', async () => {
    renderApp({ path: '/patients/p1', routes: routes() })
    const hr = await rule('Heart rate critical')
    await changeBelow(hr, '')
    expect(within(hr).getByText(/^Change Heart rate critical/)).toHaveTextContent(
      'to alerting above 150 bpm? It applies within a few seconds. It will no longer raise a critical alert on low heart rate.',
    )
  })

  it('links the form’s error to its inputs', async () => {
    renderApp({ path: '/patients/p1', routes: routes() })
    const hr = await rule('Heart rate critical')
    await changeBelow(hr, 'abc')
    const below = within(hr).getByLabelText('Alert below (bpm)')
    expect(below).toHaveAccessibleDescription(/Alert below must be a number/)
  })

  it('clears the last "Saved" message when another change starts', async () => {
    renderApp({
      path: '/patients/p1',
      routes: routes({
        'PUT /v1/patients/p1/thresholds/heart_rate/critical': () =>
          json({ ...hrCriticalOverride, min_value: 35 }),
      }),
    })
    const hr = await rule('Heart rate critical')
    await changeBelow(hr, '35')
    await userEvent.click(within(hr).getByRole('button', { name: 'Save change' }))
    const status = await within(await section()).findByRole('status')
    await waitFor(() => expect(status).toHaveTextContent('Saved'))

    await userEvent.click(within(hr).getByRole('button', { name: 'Edit Heart rate critical' }))
    expect(status).toBeEmptyDOMElement()
  })

  it('shows a save even when an older load of the rules lands after it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let hrNow = hrCriticalOverride
    // While set, rules requests wait, each answered with the rules in force
    // when it was made: a load that predates the save.
    let held: (() => void)[] | null = null
    let releasePut!: () => void
    renderApp({
      path: '/patients/p1',
      routes: routes({
        'GET /v1/patients/p1/thresholds': () => {
          const reply = json({ thresholds: [spo2CriticalDefault, hrWarningDefault, hrNow] })
          if (!held) return reply
          return new Promise<Response>((resolve) => held!.push(() => resolve(reply)))
        },
        'PUT /v1/patients/p1/thresholds/heart_rate/critical': () =>
          new Promise<Response>((resolve) => {
            releasePut = () => {
              hrNow = { ...hrCriticalOverride, min_value: 35 }
              resolve(json(hrNow))
            }
          }),
        // No reply, so this list loads everything again meanwhile.
        'PUT /v1/patients/p1/thresholds/spo2/critical': () => {
          throw new TypeError('Failed to fetch')
        },
      }),
    })
    const hr = await rule('Heart rate critical')
    await changeBelow(hr, '35')
    await userEvent.click(within(hr).getByRole('button', { name: 'Save change' }))
    held = []
    const spo2 = await rule('SpO₂ critical')
    await userEvent.click(within(spo2).getByRole('button', { name: 'Edit SpO₂ critical' }))
    const below = within(spo2).getByLabelText('Alert below (%)')
    await userEvent.clear(below)
    await userEvent.type(below, '88')
    await userEvent.click(within(spo2).getByRole('button', { name: 'Review change' }))
    await userEvent.click(within(spo2).getByRole('button', { name: 'Save change' }))
    await waitFor(() => expect(held!.length).toBeGreaterThan(0))

    // The save lands while that load is still out, and only then the load.
    const stale = held!
    held = null
    releasePut()
    await within(await section()).findByText(/Heart rate critical now alerts below 35/)
    stale.forEach((release) => release())
    await act(async () => {})
    await waitFor(() => expect(hr).toHaveTextContent('Alerts below 35 or above 150 bpm'))
    await act(async () => {})
    expect(hr).toHaveTextContent('Alerts below 35 or above 150 bpm')
  })

  describe('rules a change can’t be made to', () => {
    // An override whose window matches no default (say, the default's window
    // changed since): the API would write to the default's window instead.
    const hrCritical60 = { ...hrCriticalDefault, window_seconds: 60 }

    it('offers no change for an override that matches no single default, and names both by window', async () => {
      renderApp({
        path: '/patients/p1',
        routes: routes({
          'GET /v1/patients/p1/thresholds': () =>
            json({ thresholds: [hrCritical60, hrCriticalOverride] }),
          'GET /v1/thresholds/defaults': () => json({ thresholds: [hrCritical60] }),
          'GET /v1/wards/ICU/thresholds': () => json({ thresholds: [hrCritical60] }),
        }),
      })
      const orphan = await rule('Heart rate critical, instant')
      expect(orphan).toHaveTextContent(
        "There is no default rule for it. It can't be changed here: it doesn't match a single default rule.",
      )
      expect(within(orphan).queryByRole('button')).not.toBeInTheDocument()
      const other = await rule('Heart rate critical, 60 s average')
      expect(
        within(other).getByRole('button', { name: 'Edit Heart rate critical, 60 s average' }),
      ).toBeInTheDocument()
    })

    it('offers no change when there are two defaults for a metric and severity', async () => {
      renderApp({
        path: '/patients/p1',
        routes: routes({
          'GET /v1/patients/p1/thresholds': () =>
            json({ thresholds: [hrCriticalDefault, hrCritical60] }),
          'GET /v1/thresholds/defaults': () =>
            json({ thresholds: [hrCriticalDefault, hrCritical60] }),
        }),
      })
      const instant = await rule('Heart rate critical, instant')
      expect(within(instant).queryByRole('button')).not.toBeInTheDocument()
      expect(
        within(await rule('Heart rate critical, 60 s average')).queryByRole('button'),
      ).not.toBeInTheDocument()
    })

    it('offers no change until the defaults load', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      renderApp({
        path: '/patients/p1',
        routes: routes({
          'GET /v1/thresholds/defaults': () => json({ error: 'internal', message: 'x' }, 500),
        }),
      })
      const hr = await rule('Heart rate critical')
      await within(await section()).findByText(/Couldn't load the default rules/)
      expect(hr).toHaveTextContent('It can be changed once the default rules have loaded.')
      expect(within(hr).queryByRole('button')).not.toBeInTheDocument()
    })
  })

  describe("a ward's defaults", () => {
    const hrCriticalWard = { ...hrCriticalDefault, min_value: 35, source: 'ward' }

    it("says which rules are the ward's, and that an override replaces the ward's", async () => {
      renderApp({
        path: '/patients/p1',
        routes: routes({
          'GET /v1/patients/p1/thresholds': () =>
            json({
              thresholds: [
                spo2CriticalDefault,
                { ...hrWarningDefault, source: 'ward' },
                hrCriticalOverride,
              ],
            }),
          'GET /v1/wards/ICU/thresholds': () =>
            json({ thresholds: [hrCriticalWard, hrWarningDefault, spo2CriticalDefault] }),
        }),
      })
      expect(await rule('Heart rate warning')).toHaveTextContent("The ward's default.")
      expect(await rule('Heart rate critical')).toHaveTextContent(
        "This patient's own setting. The ward's default alerts below 35 or above 150 bpm.",
      )
      expect(await rule('SpO₂ critical')).toHaveTextContent('The default.')
    })

    it("resets an override to the ward's default", async () => {
      let hrNow = hrCriticalOverride
      renderApp({
        path: '/patients/p1',
        routes: routes({
          'GET /v1/patients/p1/thresholds': () =>
            json({ thresholds: [spo2CriticalDefault, hrWarningDefault, hrNow] }),
          'GET /v1/wards/ICU/thresholds': () =>
            json({ thresholds: [hrCriticalWard, hrWarningDefault, spo2CriticalDefault] }),
          'DELETE /v1/patients/p1/thresholds/heart_rate/critical': () => {
            hrNow = hrCriticalWard
            return json(hrNow)
          },
        }),
      })
      const hr = await rule('Heart rate critical')
      await userEvent.click(
        within(hr).getByRole('button', { name: "Reset Heart rate critical to the ward's default" }),
      )
      expect(within(hr).getByText(/^Reset Heart rate critical/)).toHaveTextContent(
        "Reset Heart rate critical to the ward's default, alerting below 35 or above 150 bpm?",
      )
      await userEvent.click(within(hr).getByRole('button', { name: 'Reset' }))
      expect(await within(await section()).findByRole('status')).toHaveTextContent(
        "Reset: Heart rate critical is back to the ward's default, alerting below 35 or above 150 bpm.",
      )
      expect(hr).toHaveTextContent("Alerts below 35 or above 150 bpm (instant).The ward's default.")
    })

    it("offers no reset until the ward's rules load, then says what it restores", async () => {
      let wardUp = false
      renderApp({
        path: '/patients/p1',
        routes: routes({
          'GET /v1/wards/ICU/thresholds': () =>
            wardUp
              ? json({ thresholds: [hrCriticalWard, hrWarningDefault, spo2CriticalDefault] })
              : json({ error: 'unavailable', message: 'x' }, 503),
        }),
      })
      const hr = await rule('Heart rate critical')
      await within(await section()).findByText(/Couldn't load the ward's default rules/)
      expect(hr).toHaveTextContent("This patient's own setting.")
      expect(
        within(hr).getByRole('button', { name: 'Edit Heart rate critical' }),
      ).toBeInTheDocument()
      expect(within(hr).queryByRole('button', { name: /^Reset/ })).not.toBeInTheDocument()

      wardUp = true
      await userEvent.click(within(await section()).getByRole('button', { name: /Try again/ }))
      expect(
        await within(hr).findByRole('button', {
          name: "Reset Heart rate critical to the ward's default",
        }),
      ).toHaveTextContent("Reset to ward's default")
      expect(hr).toHaveTextContent("The ward's default alerts below 35 or above 150 bpm.")
    })

    it("keeps saying what a reset restores while the ward's rules load again", async () => {
      let wardUp = true
      renderApp({
        path: '/patients/p1',
        routes: routes({
          'GET /v1/wards/ICU/thresholds': () =>
            wardUp
              ? json({ thresholds: [hrCriticalWard, hrWarningDefault, spo2CriticalDefault] })
              : json({ error: 'unavailable', message: 'x' }, 503),
          'PUT /v1/patients/p1/thresholds/heart_rate/warning': () =>
            json({ error: 'x', message: 'x' }, 504),
        }),
      })
      const hr = await rule('Heart rate critical')
      await userEvent.click(
        await within(hr).findByRole('button', {
          name: "Reset Heart rate critical to the ward's default",
        }),
      )
      const question =
        "Reset Heart rate critical to the ward's default, alerting below 35 or above 150 bpm?"
      expect(within(hr).getByText(/^Reset Heart rate critical/)).toHaveTextContent(question)

      // Another rule's save may or may not have happened, so everything loads
      // again; the ward's rules fail to.
      wardUp = false
      const warning = await rule('Heart rate warning')
      await userEvent.click(
        within(warning).getByRole('button', { name: 'Edit Heart rate warning' }),
      )
      const above = within(warning).getByLabelText('Alert above (bpm)')
      await userEvent.clear(above)
      await userEvent.type(above, '125')
      await userEvent.click(within(warning).getByRole('button', { name: 'Review change' }))
      await userEvent.click(within(warning).getByRole('button', { name: 'Save change' }))
      await within(await section()).findByText(/Couldn't load the ward's default rules/)
      expect(within(hr).getByText(/^Reset Heart rate critical/)).toHaveTextContent(question)
    })

    it("loads the ward's rules again after a save that may not have happened", async () => {
      const { fetch } = renderApp({
        path: '/patients/p1',
        routes: routes({
          'DELETE /v1/patients/p1/thresholds/heart_rate/critical': () =>
            json({ error: 'x', message: 'x' }, 504),
        }),
      })
      const hr = await rule('Heart rate critical')
      await userEvent.click(
        within(hr).getByRole('button', { name: 'Reset Heart rate critical to the default' }),
      )
      await userEvent.click(within(hr).getByRole('button', { name: 'Reset' }))
      await within(hr).findByRole('alert')
      await waitFor(() => expect(calls(fetch, 'GET', '/v1/wards/ICU/thresholds')).toHaveLength(2))
    })

    it('uses the global defaults for a patient on no ward', async () => {
      const { fetch } = renderApp({
        path: '/patients/p1',
        routes: routes({ 'GET /v1/patients/p1': () => json({ ...patient, ward: null }) }),
      })
      expect(await rule('Heart rate critical')).toHaveTextContent(
        "This patient's own setting. The default alerts below 40 or above 150 bpm.",
      )
      expect(fetch.mock.calls.some(([r]) => new URL(r.url).pathname.startsWith('/v1/wards'))).toBe(
        false,
      )
    })

    it("links to the patient's ward", async () => {
      renderApp({ path: '/patients/p1', routes: routes() })
      expect(await screen.findByRole('link', { name: 'ICU' })).toHaveAttribute('href', '/wards/ICU')
    })
  })
})

describe('ward alert thresholds', () => {
  const ward = 'Ward A'
  const wardPath = '/v1/wards/Ward%20A/thresholds'
  const hrCriticalWard = { ...hrCriticalDefault, min_value: 35, source: 'ward' }
  const wardChange = { ...change, new_min: 35, old_min: 40 }

  function wardRoutes(overrides = {}) {
    return {
      // The ward page's live tiles.
      'GET /v1/patients': () => json({ patients: [] }),
      [`GET ${wardPath}`]: () =>
        json({ thresholds: [spo2CriticalDefault, hrWarningDefault, hrCriticalWard] }),
      'GET /v1/thresholds/defaults': () =>
        json({ thresholds: [hrCriticalDefault, hrWarningDefault, spo2CriticalDefault] }),
      [`GET ${wardPath}/changes`]: () => json({ changes: [wardChange] }),
      ...overrides,
    }
  }
  const path = `/wards/${encodeURIComponent(ward)}`

  it("lists the ward's rules, what its own replace, and its changes", async () => {
    renderApp({ path, routes: wardRoutes() })
    expect(await screen.findByRole('heading', { level: 1, name: ward })).toBeInTheDocument()
    expect(await rule('Heart rate critical')).toHaveTextContent(
      "Alerts below 35 or above 150 bpm (instant).This ward's own setting. The default alerts below 40 or above 150 bpm.",
    )
    expect(await rule('Heart rate warning')).toHaveTextContent('The default.')
    expect(await within(await section()).findByText(/dr@example\.com/)).toHaveTextContent(
      'set Heart rate critical to alert below 35 or above 150 bpm, from below 40 or above 150 bpm.',
    )
  })

  it("sets a ward's default after confirming", async () => {
    let saved: unknown
    let hrNow = hrCriticalWard
    const { fetch } = renderApp({
      path,
      routes: wardRoutes({
        [`GET ${wardPath}`]: () =>
          json({ thresholds: [spo2CriticalDefault, hrWarningDefault, hrNow] }),
        [`PUT ${wardPath}/heart_rate/critical`]: async (request: Request) => {
          saved = await request.json()
          hrNow = { ...hrCriticalWard, min_value: 30 }
          return json(hrNow)
        },
      }),
    })
    const hr = await rule('Heart rate critical')
    await userEvent.click(within(hr).getByRole('button', { name: 'Edit Heart rate critical' }))
    const below = within(hr).getByLabelText('Alert below (bpm)')
    await userEvent.clear(below)
    await userEvent.type(below, '30')
    await userEvent.click(within(hr).getByRole('button', { name: 'Review change' }))
    await userEvent.click(within(hr).getByRole('button', { name: 'Save change' }))

    expect(await within(await section()).findByRole('status')).toHaveTextContent(
      'Saved: Heart rate critical now alerts below 30 or above 150 bpm.',
    )
    expect(saved).toEqual({
      min_value: 30,
      max_value: 150,
      expected_min: 35,
      expected_max: 150,
      expected_updated_at: at,
    })
    expect(hr).toHaveTextContent('Alerts below 30 or above 150 bpm (instant).')
    await waitFor(() => expect(calls(fetch, 'GET', `${wardPath}/changes`)).toHaveLength(2))
  })

  it("resets a ward's default to the global one", async () => {
    let hrNow = hrCriticalWard
    const { fetch } = renderApp({
      path,
      routes: wardRoutes({
        [`GET ${wardPath}`]: () =>
          json({ thresholds: [spo2CriticalDefault, hrWarningDefault, hrNow] }),
        [`DELETE ${wardPath}/heart_rate/critical`]: () => {
          hrNow = hrCriticalDefault
          return json(hrNow)
        },
      }),
    })
    const hr = await rule('Heart rate critical')
    expect(
      within(await rule('Heart rate warning')).queryByRole('button', { name: /^Reset/ }),
    ).not.toBeInTheDocument()
    await userEvent.click(
      within(hr).getByRole('button', { name: 'Reset Heart rate critical to the default' }),
    )
    expect(within(hr).getByText(/^Reset Heart rate critical/)).toHaveTextContent(
      'Reset Heart rate critical to the default, alerting below 40 or above 150 bpm?',
    )
    await userEvent.click(within(hr).getByRole('button', { name: 'Reset' }))
    expect(await within(await section()).findByRole('status')).toHaveTextContent(
      'Reset: Heart rate critical is back to the default, alerting below 40 or above 150 bpm.',
    )
    expect(hr).toHaveTextContent('The default.')
    const deletes = calls(fetch, 'DELETE', `${wardPath}/heart_rate/critical`)
    expect(deletes).toHaveLength(1)
    expect(Object.fromEntries(new URL(deletes[0].url).searchParams)).toEqual({
      expected_min: '35',
      expected_max: '150',
      expected_updated_at: at,
    })
  })

  it('says when the ward has no patients any more', async () => {
    renderApp({
      path,
      routes: wardRoutes({
        [`PUT ${wardPath}/heart_rate/critical`]: () =>
          json({ error: 'not_found', message: 'x' }, 404),
      }),
    })
    const hr = await rule('Heart rate critical')
    await userEvent.click(within(hr).getByRole('button', { name: 'Edit Heart rate critical' }))
    const above = within(hr).getByLabelText('Alert above (bpm)')
    await userEvent.clear(above)
    await userEvent.type(above, '160')
    await userEvent.click(within(hr).getByRole('button', { name: 'Review change' }))
    await userEvent.click(within(hr).getByRole('button', { name: 'Save change' }))
    expect(await within(hr).findByRole('alert')).toHaveTextContent(
      "The ward has no patients any more, so its defaults can't be set.",
    )
  })

  it('says when there was no ward default left to reset, and shows the rules again', async () => {
    let hrNow = hrCriticalWard
    const { fetch } = renderApp({
      path,
      routes: wardRoutes({
        [`GET ${wardPath}`]: () =>
          json({ thresholds: [spo2CriticalDefault, hrWarningDefault, hrNow] }),
        [`DELETE ${wardPath}/heart_rate/critical`]: () => {
          hrNow = hrCriticalDefault
          return json({ error: 'not_found', message: 'x' }, 404)
        },
      }),
    })
    const hr = await rule('Heart rate critical')
    await userEvent.click(
      within(hr).getByRole('button', { name: 'Reset Heart rate critical to the default' }),
    )
    await userEvent.click(within(hr).getByRole('button', { name: 'Reset' }))
    expect(await within(hr).findByRole('alert')).toHaveTextContent(
      'There was no ward default to reset: someone may have reset it already.',
    )
    await waitFor(() => expect(hr).toHaveTextContent('The default.'))
    expect(calls(fetch, 'GET', wardPath).length).toBeGreaterThan(1)
  })

  it('keeps the rules shown when the ward turns out to have no patients any more', async () => {
    let wardGone = false
    renderApp({
      path,
      routes: wardRoutes({
        [`GET ${wardPath}`]: () =>
          wardGone
            ? json({ error: 'not_found', message: 'x' }, 404)
            : json({ thresholds: [spo2CriticalDefault, hrWarningDefault, hrCriticalWard] }),
        [`DELETE ${wardPath}/heart_rate/critical`]: () => {
          wardGone = true
          return json({ error: 'not_found', message: 'x' }, 404)
        },
      }),
    })
    const hr = await rule('Heart rate critical')
    await userEvent.click(
      within(hr).getByRole('button', { name: 'Reset Heart rate critical to the default' }),
    )
    await userEvent.click(within(hr).getByRole('button', { name: 'Reset' }))
    expect(
      await within(await section()).findByText('No ward by this name has patients in PulseSync.'),
    ).toBeInTheDocument()
    expect(within(hr).getByRole('alert')).toHaveTextContent(
      'There was no ward default to reset: someone may have reset it already.',
    )
    expect(await section()).toHaveTextContent('These are the rules last loaded')
  })

  it('opens a ward whose path has a stray "%", typed in the address bar', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    renderApp({
      path: '/wards/50%',
      routes: wardRoutes({
        'GET /v1/wards/50%25/thresholds': () => json({ thresholds: [hrCriticalWard] }),
        'GET /v1/wards/50%25/thresholds/changes': () => json({ changes: [] }),
      }),
    })
    expect(await screen.findByRole('heading', { level: 1, name: '50%' })).toBeInTheDocument()
    expect(await rule('Heart rate critical')).toHaveTextContent("This ward's own setting.")
  })

  it('starts afresh on moving to another ward, leaving an open change behind', async () => {
    const { navigate } = renderApp({
      path,
      routes: wardRoutes({
        'GET /v1/wards/Ward%20B/thresholds': () => json({ thresholds: [hrCriticalWard] }),
        'GET /v1/wards/Ward%20B/thresholds/changes': () => json({ changes: [] }),
      }),
    })
    const hr = await rule('Heart rate critical')
    await userEvent.click(within(hr).getByRole('button', { name: 'Edit Heart rate critical' }))
    expect(within(hr).getByLabelText('Alert below (bpm)')).toBeInTheDocument()
    navigate('/wards/Ward%20B')
    expect(await screen.findByRole('heading', { level: 1, name: 'Ward B' })).toBeInTheDocument()
    const next = await rule('Heart rate critical')
    expect(
      within(next).getByRole('button', { name: 'Edit Heart rate critical' }),
    ).toBeInTheDocument()
    expect(within(next).queryByLabelText('Alert below (bpm)')).not.toBeInTheDocument()
  })

  it('shows "page not found" for a ward path with more segments', async () => {
    renderApp({ path: '/wards/a/b' })
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument()
  })

  it('shows the server’s reason for a 409, and the rules in force again', async () => {
    const { fetch } = renderApp({
      path,
      routes: wardRoutes({
        [`PUT ${wardPath}/heart_rate/critical`]: () =>
          json({ error: 'conflict', message: 'there is no single default rule' }, 409),
      }),
    })
    const hr = await rule('Heart rate critical')
    await userEvent.click(within(hr).getByRole('button', { name: 'Edit Heart rate critical' }))
    const above = within(hr).getByLabelText('Alert above (bpm)')
    await userEvent.clear(above)
    await userEvent.type(above, '160')
    await userEvent.click(within(hr).getByRole('button', { name: 'Review change' }))
    await userEvent.click(within(hr).getByRole('button', { name: 'Save change' }))
    expect(await within(hr).findByRole('alert')).toHaveTextContent(
      'The server said: there is no single default rule. The rules in force are shown again.',
    )
    await waitFor(() => expect(calls(fetch, 'GET', wardPath)).toHaveLength(2))
  })

  it('is read-only for viewers', async () => {
    renderApp({ path, routes: wardRoutes(viewer) })
    await rule('Heart rate critical')
    expect(within(await section()).queryByRole('button')).not.toBeInTheDocument()
  })

  it('says when no ward by the name has patients', async () => {
    renderApp({
      path: '/wards/nowhere',
      routes: {
        'GET /v1/wards/nowhere/thresholds': () => json({ error: 'not_found', message: 'x' }, 404),
        'GET /v1/wards/nowhere/thresholds/changes': () =>
          json({ error: 'not_found', message: 'x' }, 404),
        'GET /v1/thresholds/defaults': () => json({ thresholds: [] }),
        'GET /v1/patients': () => json({ patients: [] }),
      },
    })
    expect(await within(await section()).findByRole('alert')).toHaveTextContent(
      'No ward by this name has patients in PulseSync.',
    )
    expect(within(await section()).getAllByRole('alert')).toHaveLength(1)
    expect(await section()).not.toHaveTextContent('Recent changes')
    expect(await section()).not.toHaveTextContent('Changes apply')
  })

  it.each([
    ['a/b', '/v1/wards/a%2Fb/thresholds'],
    ['a%2Fb', '/v1/wards/a%252Fb/thresholds'],
    ['50%', '/v1/wards/50%25/thresholds'],
    ['Ward #2?', '/v1/wards/Ward%20%232%3F/thresholds'],
  ])('opens ward %j from its link on the overview', async (name, apiPath) => {
    renderApp({
      routes: {
        'GET /v1/wards': () => json({ wards: [{ name, patients: 1 }], unassigned: 0 }),
        'GET /v1/patients': (request: Request) => {
          expect(new URL(request.url).searchParams.get('ward')).toBe(name)
          return json({
            patients: [{ id: 'p1', display_name: 'Ada', ward: name, device_ids: [] }],
          })
        },
        [`GET ${apiPath}`]: () => json({ thresholds: [hrCriticalWard] }),
        [`GET ${apiPath}/changes`]: () => json({ changes: [] }),
        'GET /v1/thresholds/defaults': () => json({ thresholds: [hrCriticalDefault] }),
      },
    })
    await userEvent.click(await screen.findByRole('link', { name }))
    expect(await screen.findByRole('heading', { level: 1, name })).toBeInTheDocument()
    expect(await rule('Heart rate critical')).toHaveTextContent("This ward's own setting.")
  })
})
