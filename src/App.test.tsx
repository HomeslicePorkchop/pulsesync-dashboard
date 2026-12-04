import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { emptyHistoryRoutes, fakeAuth, flushEffects, json, nurse, renderApp } from './test/helpers'

const observers: MutationObserver[] = []
afterEach(() => observers.splice(0).forEach((o) => o.disconnect()))

/**
 * The text of every node added to or removed from the page from now on, and
 * of every text changed in place, before and after, to tell what was ever
 * shown. Records are read only once delivered (jsdom does so in a microtask),
 * so text replaced in the meantime is caught as the old value or the removed
 * node.
 */
function recordShown() {
  const shown: string[] = []
  const take = (r: MutationRecord) => {
    if (r.type === 'characterData') shown.push(r.oldValue ?? '', r.target.textContent ?? '')
    else [...r.addedNodes, ...r.removedNodes].forEach((n) => shown.push(n.textContent ?? ''))
  }
  const observer = new MutationObserver((records) => records.forEach(take))
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    characterDataOldValue: true,
  })
  observers.push(observer)
  return (text: string) => {
    observer.takeRecords().forEach(take)
    return shown.some((t) => t.includes(text))
  }
}

/**
 * A handler that answers only once `release` is called (every call so far);
 * `reached` once it's first asked. `release` then lets the app take the reply
 * in, waiting as long as flushEffects does (a bounded number of turns), since
 * there's nothing on the page to wait for.
 */
function held(answer: () => Response) {
  const waiting: (() => void)[] = []
  let reach = () => {}
  const reached = new Promise<void>((resolve) => (reach = resolve))
  const handler = () => {
    reach()
    return new Promise<Response>((resolve) => waiting.push(() => resolve(answer())))
  }
  const release = async () => {
    await act(async () => waiting.splice(0).forEach((answerNow) => answerNow()))
    await flushEffects(() => false)
  }
  return { handler, reached, release }
}

const emptyWard = {
  'GET /v1/wards': () => json({ wards: [], unassigned: 0 }),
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

  it('offers to sign out, not to try again, when the session is rejected', async () => {
    const { auth } = renderApp({
      routes: {
        'GET /v1/me': () => json({ error: 'unauthenticated', message: 'bad token' }, 401),
      },
    })
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Your session was rejected. Sign out and sign in again.')
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Ward overview' })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(auth.backend.signOut).toHaveBeenCalled()
  })

  it('checks again for another user signed in in its place, never showing the first as them', async () => {
    const doctor = { uid: 'uid-doctor', email: 'doctor@example.com' }
    const nurseMe = held(() => json({ uid: nurse.uid, email: nurse.email, role: 'clinician' }))
    const asked: string[] = []
    const { auth } = renderApp({
      routes: {
        ...emptyWard,
        'GET /v1/me': (request: Request) => {
          const token = request.headers.get('Authorization') ?? ''
          asked.push(token)
          return token.endsWith(doctor.uid)
            ? json({ uid: doctor.uid, email: doctor.email, role: 'viewer' })
            : nurseMe.handler()
        },
      },
    })
    await nurseMe.reached
    // Another user, without signing out in between (say, in another tab),
    // while the first one's check is still on its way.
    const everShown = recordShown()
    act(() => auth.setUser(doctor))
    const header = await screen.findByRole('banner')
    expect(await within(header).findByText(doctor.email)).toBeInTheDocument()
    expect(within(header).getByText('viewer')).toBeInTheDocument()
    await nurseMe.release()
    expect(within(screen.getByRole('banner')).getByText(doctor.email)).toBeInTheDocument()
    // One request each: StrictMode's first, aborted before it's sent, never
    // reaches the server (renderApp's fetch), as in a browser.
    expect(asked).toEqual([`Bearer token-for-${nurse.uid}`, `Bearer token-for-${doctor.uid}`])
    expect(everShown(nurse.email!)).toBe(false)
    expect(everShown('clinician')).toBe(false)
  })
})

describe('ward overview', () => {
  it('shows an empty overview when the API has no patients', async () => {
    const { fetch } = renderApp({ routes: emptyWard })
    expect(await screen.findByText('No patients are being monitored yet.')).toBeInTheDocument()
    const paths = fetch.mock.calls.map(([req]) => new URL(req.url).pathname)
    expect(paths).toEqual(expect.arrayContaining(['/v1/me', '/v1/wards']))
    for (const [req] of fetch.mock.calls) {
      expect(req.headers.get('Authorization')).toBe(`Bearer token-for-${nurse.uid}`)
    }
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

  it('shows the patient moved to, never the one left while it was loading', async () => {
    const ada = held(() => json({ id: 'p1', display_name: 'Ada', ward: 'ICU', device_ids: [] }))
    const bo = held(() => json({ id: 'p2', display_name: 'Bo', ward: 'ICU', device_ids: [] }))
    const { navigate } = renderApp({
      path: '/patients/p1',
      routes: {
        ...emptyHistoryRoutes('p1', 'ICU'),
        ...emptyHistoryRoutes('p2', 'ICU'),
        'GET /v1/patients/p1': ada.handler,
        'GET /v1/patients/p2': bo.handler,
      },
    })
    await ada.reached
    const everShown = recordShown()
    await navigate('/patients/p2')
    await bo.reached
    // The first patient's reply lands while the second's is still on its way.
    await ada.release()
    expect(screen.getByText('Loading patient…')).toBeInTheDocument()
    await bo.release()
    expect(await screen.findByRole('heading', { name: 'Bo' })).toBeInTheDocument()
    expect(everShown('Ada')).toBe(false)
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
    renderApp({ routes: brokenWard })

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
