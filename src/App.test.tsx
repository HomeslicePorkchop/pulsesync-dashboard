import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { emptyHistoryRoutes, fakeAuth, json, nurse, renderApp } from './test/helpers'

const emptyWard = {
  'GET /v1/wards': () => json({ wards: [] }),
  'GET /v1/patients': () => json({ patients: [] }),
}

describe('signing in', () => {
  it('sends a signed-out user to the login page', async () => {
    renderApp({ path: '/settings', auth: fakeAuth(null) })
    expect(await screen.findByRole('heading', { name: 'Sign in to PulseSync' })).toBeInTheDocument()
  })

  it('signs in and returns to the page the user asked for', async () => {
    const auth = fakeAuth(null)
    renderApp({ path: '/settings', auth })
    await userEvent.type(await screen.findByLabelText('Email'), ' nurse@example.com ')
    await userEvent.type(screen.getByLabelText('Password'), 'secret')
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }))

    expect(auth.backend.signIn).toHaveBeenCalledWith('nurse@example.com', 'secret')
    expect(await screen.findByRole('heading', { name: 'Settings' })).toBeInTheDocument()
  })

  it('says why sign-in failed without saying whether the account exists', async () => {
    const auth = fakeAuth(null)
    auth.backend.signIn.mockRejectedValueOnce(
      Object.assign(new Error('x'), { code: 'auth/invalid-credential' }),
    )
    renderApp({ auth })
    await userEvent.type(await screen.findByLabelText('Email'), 'nurse@example.com')
    await userEvent.type(screen.getByLabelText('Password'), 'wrong')
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Wrong email or password.')
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  })

  it('sends a signed-in user away from the login page', async () => {
    renderApp({ path: '/login', routes: emptyWard })
    expect(await screen.findByRole('heading', { name: 'Ward overview' })).toBeInTheDocument()
  })

  it('signs out', async () => {
    const { auth } = renderApp({ routes: emptyWard })
    await userEvent.click(await screen.findByRole('button', { name: 'Sign out' }))
    expect(auth.backend.signOut).toHaveBeenCalled()
    expect(await screen.findByRole('heading', { name: 'Sign in to PulseSync' })).toBeInTheDocument()
  })
})

describe('staff check', () => {
  it('shows who is signed in, from /v1/me', async () => {
    renderApp({ routes: emptyWard })
    const header = await screen.findByRole('banner')
    expect(await within(header).findByText(nurse.email!)).toBeInTheDocument()
    expect(within(header).getByText('clinician')).toBeInTheDocument()
  })

  it("blocks a signed-in user who isn't on staff", async () => {
    renderApp({
      routes: {
        'GET /v1/me': () => json({ error: 'forbidden', message: 'not on staff' }, 403),
      },
    })
    expect(await screen.findByRole('heading', { name: 'No access' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Ward overview' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
  })

  it('shows a failed token refresh as a sign-in problem, not an API outage', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const auth = fakeAuth(nurse)
    auth.backend.getToken.mockRejectedValue(
      new Error('Firebase: Error (auth/network-request-failed).'),
    )
    renderApp({ auth })
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent("Couldn't refresh your sign-in.")
    expect(alert).not.toHaveTextContent('Firebase')
  })

  it("offers a retry rather than signing out when tokens can't be checked", async () => {
    const { auth } = renderApp({
      routes: {
        'GET /v1/me': () => json({ error: 'unavailable', message: 'try again' }, 503),
      },
    })
    expect(await screen.findByRole('alert')).toHaveTextContent("can't check sign-ins right now")
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    expect(auth.backend.signOut).not.toHaveBeenCalled()
  })
})

describe('ward overview', () => {
  it('shows an empty overview when the API has no patients', async () => {
    const { fetch } = renderApp({ routes: emptyWard })
    expect(await screen.findByText('No patients are being monitored yet.')).toBeInTheDocument()
    const paths = fetch.mock.calls.map(([req]) => new URL(req.url).pathname)
    expect(paths).toEqual(expect.arrayContaining(['/v1/me', '/v1/wards', '/v1/patients']))
    for (const [req] of fetch.mock.calls) {
      expect(req.headers.get('Authorization')).toBe(`Bearer token-for-${nurse.uid}`)
    }
  })

  it('groups patients by ward and links to each one', async () => {
    renderApp({
      routes: {
        'GET /v1/wards': () => json({ wards: [{ name: 'ICU', patients: 1 }] }),
        'GET /v1/patients': () =>
          json({
            patients: [
              { id: 'p/1', display_name: 'Ada', ward: 'ICU', device_ids: [] },
              { id: 'p2', display_name: '', ward: null, device_ids: [] },
              { id: 'p3', display_name: 'Bo', ward: '', device_ids: [] },
            ],
          }),
      },
    })
    const icu = await screen.findByRole('article', { name: 'ICU' })
    expect(within(icu).getByRole('link', { name: 'Ada' })).toHaveAttribute(
      'href',
      '/patients/p%2F1',
    )
    const noWard = screen.getByRole('article', { name: 'No ward' })
    expect(within(noWard).getByRole('link', { name: 'p2' })).toBeInTheDocument()
    expect(within(noWard).getByRole('link', { name: 'Bo' })).toBeInTheDocument()
    expect(screen.getAllByRole('article')).toHaveLength(2)
  })

  it("shows a patient whose ward /v1/wards didn't list, and wards with no patients", async () => {
    renderApp({
      routes: {
        'GET /v1/wards': () => json({ wards: [{ name: 'Ward B', patients: 0 }] }),
        'GET /v1/patients': () =>
          json({ patients: [{ id: 'p1', display_name: 'Ada', ward: 'Ward A', device_ids: [] }] }),
      },
    })
    const cards = await screen.findAllByRole('article')
    expect(cards.map((c) => c.getAttribute('aria-label'))).toEqual(['Ward A', 'Ward B'])
    expect(within(cards[0]).getByRole('link', { name: 'Ada' })).toBeInTheDocument()
    expect(within(cards[1]).getByText('No patients')).toBeInTheDocument()
  })

  it("says when the wards couldn't be loaded", async () => {
    renderApp({
      routes: {
        'GET /v1/wards': () => json({ message: 'API rate limit exceeded' }, 429),
        'GET /v1/patients': () => json({ patients: [] }),
      },
    })
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load the wards. Too many")
  })

  it('offers to sign out when the API stops accepting the user', async () => {
    const { auth } = renderApp({
      routes: {
        'GET /v1/wards': () => json({ error: 'forbidden', message: 'not on staff' }, 403),
        'GET /v1/patients': () => json({ patients: [] }),
      },
    })
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent("isn't on the PulseSync staff list")
    expect(alert).not.toHaveTextContent('not on staff')
    // Next to the message, not in it (or the alert would read the button out too).
    expect(within(alert).queryByRole('button')).not.toBeInTheDocument()
    await userEvent.click(within(alert.parentElement!).getByRole('button', { name: 'Sign out' }))
    expect(auth.backend.signOut).toHaveBeenCalled()
  })

  it("doesn't show raw errors when the API can't be reached, but logs them", async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    renderApp({
      routes: {
        'GET /v1/wards': () => Promise.reject(new TypeError('Failed to fetch')),
        'GET /v1/patients': () => json({ patients: [] }),
      },
    })
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent("The PulseSync API didn't respond.")
    expect(alert).not.toHaveTextContent('Failed to fetch')
    expect(consoleError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Failed to fetch' }),
    )
  })
})

describe('patient detail', () => {
  it('shows the patient', async () => {
    renderApp({
      path: '/patients/p1',
      routes: {
        ...emptyHistoryRoutes('p1', 'ICU'),
        'GET /v1/patients/p1': () =>
          json({ id: 'p1', display_name: 'Ada', ward: 'ICU', device_ids: ['d1', 'd2'] }),
      },
    })
    expect(await screen.findByRole('heading', { name: 'Ada' })).toBeInTheDocument()
    expect(screen.getByText('d1, d2')).toBeInTheDocument()
  })

  it("says when there's no such patient", async () => {
    renderApp({
      path: '/patients/nope',
      routes: {
        'GET /v1/patients/nope': () =>
          json({ error: 'not_found', message: 'no such patient' }, 404),
      },
    })
    expect(await screen.findByRole('heading', { name: 'Patient not found' })).toBeInTheDocument()
  })
})

describe('routes', () => {
  it('shows the settings page', async () => {
    renderApp({ path: '/settings' })
    expect(await screen.findByRole('heading', { name: 'Settings' })).toBeInTheDocument()
    expect(screen.getByText(/change patients’ alert thresholds/)).toBeInTheDocument()
  })

  it('shows a not-found page for unknown paths', async () => {
    renderApp({ path: '/nowhere' })
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument()
  })

  it('navigates from the overview to settings', async () => {
    renderApp({ routes: emptyWard })
    await userEvent.click(await screen.findByRole('link', { name: 'Settings' }))
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument(),
    )
  })
})

describe('a page that fails to render', () => {
  // `wards: null` isn't a valid reply; the overview throws on it while rendering.
  const brokenWard = {
    'GET /v1/wards': () => json({ wards: null }),
    'GET /v1/patients': () => json({ patients: [] }),
  }

  it('shows a message in its place, logs the error, and keeps the header working', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { auth } = renderApp({ routes: brokenWard })

    expect(await screen.findByRole('alert')).toHaveTextContent("This page couldn't be shown.")
    expect(screen.getByRole('heading', { name: 'Something went wrong' })).toBeInTheDocument()
    expect(consoleError.mock.calls.flat()).toContainEqual(expect.any(TypeError))
    expect(screen.getByRole('link', { name: 'Back to the ward overview' })).toHaveAttribute(
      'href',
      '/',
    )
    expect(screen.getByRole('button', { name: 'Try again' })).not.toHaveFocus()

    await userEvent.click(
      within(screen.getByRole('banner')).getByRole('button', { name: 'Sign out' }),
    )
    expect(auth.backend.signOut).toHaveBeenCalled()
    expect(await screen.findByRole('heading', { name: 'Sign in to PulseSync' })).toBeInTheDocument()
  })

  it('renders the page afresh, loading its data again, on "Try again"', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let replies = 0
    renderApp({
      routes: {
        ...emptyWard,
        'GET /v1/wards': () => json({ wards: replies++ === 0 ? null : [] }),
      },
    })

    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('No patients are being monitored yet.')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Something went wrong' })).not.toBeInTheDocument()
  })

  it('clears when the user goes to another page', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    renderApp({ routes: brokenWard })

    await screen.findByRole('heading', { name: 'Something went wrong' })
    await userEvent.click(screen.getByRole('link', { name: 'Settings' }))
    expect(await screen.findByRole('heading', { name: 'Settings' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Something went wrong' })).not.toBeInTheDocument()
  })

  it('tries again when the user follows a link to the same page', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let replies = 0
    renderApp({
      routes: {
        ...emptyWard,
        'GET /v1/wards': () => json({ wards: replies++ === 0 ? null : [] }),
      },
    })

    await userEvent.click(await screen.findByRole('link', { name: 'Back to the ward overview' }))
    expect(await screen.findByText('No patients are being monitored yet.')).toBeInTheDocument()
  })

  it('puts focus back on "Try again" after a retry that fails again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    renderApp({ routes: brokenWard })

    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    await screen.findByRole('heading', { name: 'Something went wrong' })
    expect(screen.getByRole('button', { name: 'Try again' })).toHaveFocus()
  })

  it('puts focus back after a failed retry under StrictMode too, as in production', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    renderApp({ routes: brokenWard, strict: true })

    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    await screen.findByRole('heading', { name: 'Something went wrong' })
    expect(screen.getByRole('button', { name: 'Try again' })).toHaveFocus()
  })

  it('leaves focus alone again once the user has navigated', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    renderApp({ routes: brokenWard })

    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    await screen.findByRole('heading', { name: 'Something went wrong' })
    await userEvent.click(screen.getByRole('link', { name: 'Back to the ward overview' }))
    await screen.findByRole('heading', { name: 'Something went wrong' })
    expect(screen.getByRole('button', { name: 'Try again' })).not.toHaveFocus()
  })
})

describe('an error outside the pages', () => {
  it('shows the top-level message with a reload', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    // The header renders the role as text; an object can't be rendered.
    renderApp({
      routes: {
        ...emptyWard,
        'GET /v1/me': () => json({ uid: nurse.uid, email: nurse.email, role: { name: 'x' } }),
      },
    })

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'PulseSync hit an unexpected error. Reload the page to carry on.',
    )
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument()
    expect(screen.queryByRole('banner')).not.toBeInTheDocument()
    expect(consoleError).toHaveBeenCalled()
  })
})
