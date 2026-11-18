import { act, fireEvent, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { readLastActivity } from '../auth/idle'
import { emptyHistoryRoutes, fakeAuth, json, nurse, renderApp, staffRoutes } from '../test/helpers'

/** A reply that fails the first `failures` times, then succeeds. */
function flaky(failures: number, fail: () => Response, ok: () => Response) {
  let calls = 0
  return () => (calls++ < failures ? fail() : ok())
}

function limited(seconds: number) {
  return new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
    status: 429,
    headers: { 'Content-Type': 'application/json', 'Retry-After': String(seconds) },
  })
}

// Kept before any test fakes it.
const realSetTimeout = setTimeout

/**
 * findByRole for tests that fake setTimeout, which RTL's findBy waits on:
 * lets replies land, on the real timer, until a "Try again" button shows
 * `text` (its name stays "Try again"; the countdown is hidden from it).
 */
async function findRetry(text: string) {
  for (let i = 0; i < 50; i++) {
    const button = screen.queryByRole('button', { name: 'Try again' })
    if (button?.textContent === text) return button
    await act(() => new Promise((resolve) => realSetTimeout(resolve, 0)))
  }
  throw new Error(`no "${text}" button`)
}

/** Moves the faked clock on, a second at a time, so each tick's effect sets the next. */
function wait(ms: number) {
  for (let left = ms; left > 0; left -= 1000) {
    act(() => vi.advanceTimersByTime(Math.min(left, 1000)))
  }
}

const busy = () => json({ error: 'unavailable', message: 'try again' }, 503)

afterEach(() => {
  vi.useRealTimers()
})

describe('trying again', () => {
  it('reloads the ward overview in place', async () => {
    const { fetch } = renderApp({
      routes: {
        'GET /v1/wards': flaky(1, busy, () => json({ wards: [] })),
        'GET /v1/patients': () => json({ patients: [] }),
      },
    })
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('No patients are being monitored yet.')).toBeInTheDocument()
    const wards = fetch.mock.calls.filter(([r]) => new URL(r.url).pathname === '/v1/wards')
    expect(wards).toHaveLength(2)
    // The rest of the app stayed: /v1/me wasn't fetched again, as a page reload would.
    const me = fetch.mock.calls.filter(([r]) => new URL(r.url).pathname === '/v1/me')
    expect(me).toHaveLength(1)
  })

  it('reloads a patient in place', async () => {
    renderApp({
      path: '/patients/p1',
      routes: {
        ...emptyHistoryRoutes('p1', 'ICU'),
        'GET /v1/patients/p1': flaky(1, busy, () =>
          json({ id: 'p1', display_name: 'Ada', ward: 'ICU', device_ids: [] }),
        ),
      },
    })
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('heading', { name: 'Ada' })).toBeInTheDocument()
  })

  it('reloads the staff check in place when tokens couldn’t be checked', async () => {
    const auth = fakeAuth(nurse)
    renderApp({
      auth,
      routes: {
        'GET /v1/me': flaky(1, busy, staffRoutes['GET /v1/me']),
        'GET /v1/wards': () => json({ wards: [] }),
        'GET /v1/patients': () => json({ patients: [] }),
      },
    })
    const button = await screen.findByRole('button', { name: 'Try again' })
    expect(screen.getByRole('alert')).not.toContainElement(button)
    await userEvent.click(button)
    expect(await screen.findByRole('heading', { name: 'Ward overview' })).toBeInTheDocument()
    expect(auth.backend.signOut).not.toHaveBeenCalled()
  })

  it('waits as long as Retry-After says, and says how long', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const { fetch } = renderApp({
      routes: {
        'GET /v1/wards': flaky(
          1,
          () => limited(30),
          () => json({ wards: [] }),
        ),
        'GET /v1/patients': () => json({ patients: [] }),
      },
    })
    const button = await findRetry('Try again in 30 s')
    expect(screen.getByRole('alert')).toHaveTextContent('Wait 30 seconds, then try again.')
    // So a focused button isn't re-read each second.
    expect(button).toHaveAccessibleName('Try again')
    // Focusable while waiting, so keyboard users find it, but it does nothing.
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(button).toBeEnabled()
    // The countdown isn't announced: it's outside the alert.
    expect(screen.getByRole('alert')).not.toContainElement(button)
    fireEvent.click(button)
    wait(10_000)
    expect(button).toHaveTextContent('Try again in 20 s')
    wait(20_000 - 1)
    expect(button).toHaveTextContent('Try again in 1 s')
    wait(1)
    expect(button).toHaveTextContent(/^Try again$/)
    expect(button).toHaveAttribute('aria-disabled', 'false')
    const wards = () => fetch.mock.calls.filter(([r]) => new URL(r.url).pathname === '/v1/wards')
    expect(wards()).toHaveLength(1)
    vi.useRealTimers()
    await userEvent.click(button)
    expect(await screen.findByText('No patients are being monitored yet.')).toBeInTheDocument()
  })

  it('enables on time for a Retry-After date, between whole seconds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(Date.parse('2026-11-10T12:00:00.500Z'))
    renderApp({
      routes: {
        'GET /v1/wards': () =>
          new Response('{}', {
            status: 429,
            headers: { 'Retry-After': 'Tue, 10 Nov 2026 12:00:30 GMT' },
          }),
        'GET /v1/patients': () => json({ patients: [] }),
      },
    })
    const button = await findRetry('Try again in 30 s')
    wait(500)
    expect(button).toHaveTextContent('Try again in 29 s')
    wait(28_999)
    expect(button).toHaveTextContent('Try again in 1 s')
    wait(1)
    expect(button).toHaveTextContent(/^Try again$/)
  })

  it('counts down again, and keeps focus, when trying again is limited too', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    renderApp({
      routes: {
        'GET /v1/wards': flaky(
          2,
          () => limited(5),
          () => json({ wards: [] }),
        ),
        'GET /v1/patients': () => json({ patients: [] }),
      },
    })
    const first = await findRetry('Try again in 5 s')
    wait(5_000)
    fireEvent.click(first)
    const second = await findRetry('Try again in 5 s')
    expect(second).toHaveAttribute('aria-disabled', 'true')
    expect(second).toHaveFocus()
    wait(5_000)
    expect(second).toHaveTextContent(/^Try again$/)
  })

  it('lets you try again at once without Retry-After', async () => {
    renderApp({
      routes: {
        'GET /v1/wards': () => json({ message: 'API rate limit exceeded' }, 429),
        'GET /v1/patients': () => json({ patients: [] }),
      },
    })
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeEnabled()
  })

  it('focuses Sign out when trying again is refused access', async () => {
    renderApp({
      routes: {
        'GET /v1/wards': flaky(1, busy, () =>
          json({ error: 'forbidden', message: 'not on staff' }, 403),
        ),
        'GET /v1/patients': () => json({ patients: [] }),
      },
    })
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    const alert = await screen.findByText(/isn't on the PulseSync staff list/)
    expect(within(alert.parentElement!).getByRole('button', { name: 'Sign out' })).toHaveFocus()
  })

  it('offers sign-out rather than trying again when access is refused', async () => {
    renderApp({
      routes: {
        'GET /v1/wards': () => json({ error: 'forbidden', message: 'not on staff' }, 403),
        'GET /v1/patients': () => json({ patients: [] }),
      },
    })
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent("isn't on the PulseSync staff list")
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
  })
})

describe('signing out', () => {
  it('hides the page when signing out fails, and can try again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { auth } = renderApp({
      routes: {
        'GET /v1/wards': () => json({ wards: [] }),
        'GET /v1/patients': () => json({ patients: [] }),
      },
    })
    auth.backend.signOut.mockRejectedValueOnce(new Error('storage error'))
    await userEvent.click(await screen.findByRole('button', { name: 'Sign out' }))
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't sign out")
    expect(screen.queryByRole('heading', { name: 'Ward overview' })).not.toBeInTheDocument()
    const button = screen.getByRole('button', { name: 'Sign out' })
    expect(button).toHaveFocus()
    // A reload or a restored tab counts as idle, and input doesn't save a time back.
    expect(readLastActivity()).toBeNull()
    // Past the 5 s between saves, so this input would be saved.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 6_000)
    await userEvent.keyboard('a')
    expect(readLastActivity()).toBeNull()
    vi.useRealTimers()
    await userEvent.click(button)
    expect(await screen.findByRole('heading', { name: 'Sign in to PulseSync' })).toBeInTheDocument()
  })

  it('says so again, with focus, when it fails again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { auth } = renderApp({
      routes: {
        'GET /v1/wards': () => json({ wards: [] }),
        'GET /v1/patients': () => json({ patients: [] }),
      },
    })
    auth.backend.signOut.mockRejectedValue(new Error('storage error'))
    await userEvent.click(await screen.findByRole('button', { name: 'Sign out' }))
    const first = await screen.findByRole('button', { name: 'Sign out' })
    await userEvent.click(first)
    await vi.waitFor(() => expect(auth.backend.signOut).toHaveBeenCalledTimes(2))
    const second = await vi.waitFor(() => {
      const button = screen.getByRole('button', { name: 'Sign out' })
      expect(button).not.toBe(first)
      return button
    })
    expect(second).toHaveFocus()
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't sign out")
  })

  it.each([
    ['ended some other way, e.g. a revoked token', 'after'],
    ['was signed out in memory as sign-out failed, as Firebase does', 'during'],
  ])('starts the next session on the page, if the last %s', async (_, when) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { auth } = renderApp({
      routes: {
        'GET /v1/wards': () => json({ wards: [] }),
        'GET /v1/patients': () => json({ patients: [] }),
      },
    })
    auth.backend.signOut.mockImplementationOnce(async () => {
      if (when === 'during') auth.setUser(null)
      throw new Error('storage error')
    })
    await userEvent.click(await screen.findByRole('button', { name: 'Sign out' }))
    if (when === 'after') {
      await screen.findByRole('heading', { name: "Couldn't sign out" })
      act(() => auth.setUser(null))
    }
    await userEvent.type(await screen.findByLabelText('Email'), 'nurse@example.com')
    await userEvent.type(screen.getByLabelText('Password'), 'secret')
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(await screen.findByRole('heading', { name: 'Ward overview' })).toBeInTheDocument()
  })

  it('says so from the no-access screen too', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { auth } = renderApp({
      routes: { 'GET /v1/me': () => json({ error: 'forbidden', message: 'not on staff' }, 403) },
    })
    auth.backend.signOut.mockRejectedValueOnce(new Error('storage error'))
    await userEvent.click(await screen.findByRole('button', { name: 'Sign out' }))
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't sign out")
    expect(screen.queryByText(/isn't on the PulseSync staff list/)).not.toBeInTheDocument()
  })
})
