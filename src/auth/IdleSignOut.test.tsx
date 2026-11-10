import { act, fireEvent, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { json, renderApp } from '../test/helpers'
import { fakeAuth, nurse } from '../test/helpers'
import { IDLE_TIMEOUT_MS, IDLE_WARNING_MS, readLastActivity } from './idle'

const emptyWard = {
  'GET /v1/wards': () => json({ wards: [] }),
  'GET /v1/patients': () => json({ patients: [] }),
}
const minute = 60_000
const second = 1000
const notice = 'You were signed out after 15 minutes without activity.'

/** Lets time pass: the clock and the idle check's interval, not Testing Library's timeouts. */
function wait(ms: number) {
  act(() => vi.advanceTimersByTime(ms))
}

function fakeClock() {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
}

async function signedIn(options: Parameters<typeof renderApp>[0] = {}) {
  fakeClock()
  const app = renderApp({ routes: emptyWard, ...options })
  await screen.findByText('No patients are being monitored yet.')
  return app
}

async function signIn() {
  await userEvent.type(await screen.findByLabelText('Email'), 'nurse@example.com')
  await userEvent.type(screen.getByLabelText('Password'), 'secret')
  await userEvent.click(screen.getByRole('button', { name: 'Sign in' }))
}

afterEach(() => {
  vi.useRealTimers()
})

describe('idle sign-out', () => {
  it('signs out after 15 minutes without input and says why on the login page', async () => {
    const { auth } = await signedIn()
    wait(IDLE_TIMEOUT_MS - second)
    expect(auth.backend.signOut).not.toHaveBeenCalled()
    wait(second)
    expect(auth.backend.signOut).toHaveBeenCalledTimes(1)
    expect(await screen.findByRole('heading', { name: 'Sign in to PulseSync' })).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent(notice)
    expect(screen.getByRole('status')).toHaveFocus()
  })

  it('sends whoever signs in next to the overview, not the last user’s page', async () => {
    fakeClock()
    renderApp({ path: '/settings', routes: emptyWard })
    await screen.findByRole('heading', { name: 'Settings' })
    wait(IDLE_TIMEOUT_MS)
    vi.useRealTimers()
    await signIn()
    expect(await screen.findByRole('heading', { name: 'Ward overview' })).toBeInTheDocument()
  })

  it('warns a minute before, hiding the page behind a countdown', async () => {
    const { container } = await signedIn()
    wait(IDLE_TIMEOUT_MS - IDLE_WARNING_MS - second)
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    wait(second)
    const dialog = screen.getByRole('alertdialog')
    expect(dialog).toHaveTextContent("you'll be signed out in 60 s")
    // Focus is on the dialog, not its button, so a stray Enter can't choose it.
    expect(dialog).toHaveFocus()
    // The page behind can't be reached by keyboard or assistive technology.
    expect(container.querySelector('.idle-content')).toHaveAttribute('inert')
    wait(15 * second)
    expect(dialog).toHaveTextContent('signed out in 45 s')
  })

  it('keeps the session when the user chooses to stay signed in', async () => {
    const { auth, container } = await signedIn()
    const settings = screen.getByRole('link', { name: 'Settings' })
    settings.focus()
    wait(IDLE_TIMEOUT_MS - 30 * second)
    fireEvent.click(screen.getByRole('button', { name: 'Stay signed in' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(container.querySelector('.idle-content')).not.toHaveAttribute('inert')
    expect(settings).toHaveFocus()
    wait(IDLE_TIMEOUT_MS - second)
    expect(auth.backend.signOut).not.toHaveBeenCalled()
    wait(second)
    expect(auth.backend.signOut).toHaveBeenCalled()
  })

  it('restarts the countdown from the last deliberate input', async () => {
    const { auth } = await signedIn()
    wait(10 * minute)
    fireEvent.keyDown(document.body, { key: 'a' })
    wait(5 * minute)
    fireEvent.pointerDown(document.body)
    wait(IDLE_TIMEOUT_MS - second)
    expect(auth.backend.signOut).not.toHaveBeenCalled()
    wait(second)
    expect(auth.backend.signOut).toHaveBeenCalled()
  })

  it("doesn't count pointer movement as activity", async () => {
    const { auth } = await signedIn()
    for (let i = 0; i < 15; i++) {
      wait(minute)
      fireEvent.pointerMove(document.body)
    }
    expect(auth.backend.signOut).toHaveBeenCalled()
  })

  it('ignores stray input once the warning shows', async () => {
    const { auth } = await signedIn()
    wait(IDLE_TIMEOUT_MS - 30 * second)
    fireEvent.pointerDown(document.body)
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Enter' })
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    wait(30 * second)
    expect(auth.backend.signOut).toHaveBeenCalled()
  })

  it('signs out at once when a sleeping laptop wakes past the timeout', async () => {
    const { auth } = await signedIn()
    // The clock jumps, but the interval doesn't fire during "sleep".
    act(() => vi.setSystemTime(Date.now() + IDLE_TIMEOUT_MS + minute))
    expect(auth.backend.signOut).not.toHaveBeenCalled()
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(auth.backend.signOut).toHaveBeenCalledTimes(1)
  })

  it('signs out, rather than restarting, when input arrives first on waking', async () => {
    const { auth } = await signedIn()
    act(() => vi.setSystemTime(Date.now() + IDLE_TIMEOUT_MS + minute))
    fireEvent.keyDown(document.body, { key: 'a' })
    expect(auth.backend.signOut).toHaveBeenCalledTimes(1)
  })

  it('shows the warning, not a sign-out, when waking inside the last minute', async () => {
    const { auth } = await signedIn()
    act(() => vi.setSystemTime(Date.now() + IDLE_TIMEOUT_MS - 20 * second))
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(screen.getByRole('alertdialog')).toHaveTextContent('signed out in 20 s')
    expect(auth.backend.signOut).not.toHaveBeenCalled()
  })

  it("isn't delayed when the clock is set back", async () => {
    const { auth } = await signedIn()
    act(() => vi.setSystemTime(Date.now() - 60 * minute))
    // The next check (within a second) counts from the new time, not 60 minutes ahead.
    wait(IDLE_TIMEOUT_MS + second)
    expect(auth.backend.signOut).toHaveBeenCalled()
  })

  it('tries again when signing out fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { auth } = await signedIn()
    auth.backend.signOut.mockRejectedValueOnce(new Error('storage error'))
    wait(IDLE_TIMEOUT_MS)
    expect(auth.backend.signOut).toHaveBeenCalledTimes(1)
    await act(async () => {}) // let the rejection land
    expect(consoleError).toHaveBeenCalled()
    wait(second)
    expect(auth.backend.signOut).toHaveBeenCalledTimes(2)
    expect(await screen.findByRole('status')).toHaveTextContent(notice)
  })

  it('saves the last input’s time, so a reload keeps counting from it', async () => {
    await signedIn()
    wait(3 * minute)
    fireEvent.keyDown(document.body, { key: 'a' })
    expect(readLastActivity()).toBe(Date.now())
  })

  it('clears the notice once the user signs in again', async () => {
    const { auth } = await signedIn()
    wait(IDLE_TIMEOUT_MS)
    vi.useRealTimers()
    await signIn()
    await screen.findByRole('heading', { name: 'Ward overview' })
    // Signed out some other way (e.g. the token was revoked): no stale idle notice.
    act(() => auth.setUser(null))
    await screen.findByRole('heading', { name: 'Sign in to PulseSync' })
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })
})

describe('idle sign-out edge cases', () => {
  it('hides the page as soon as it wakes past the deadline, even while sign-out fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { auth } = await signedIn()
    auth.backend.signOut.mockRejectedValue(new Error('storage error'))
    act(() => vi.setSystemTime(Date.now() + IDLE_TIMEOUT_MS + minute))
    wait(second)
    expect(screen.queryByText('No patients are being monitored yet.')).not.toBeInTheDocument()
    expect(screen.getByText('Signing out…')).toBeInTheDocument()
    for (let i = 0; i < 2; i++) {
      await act(async () => {}) // let the rejection land
      wait(second)
    }
    expect(auth.backend.signOut).toHaveBeenCalledTimes(3)
    expect(screen.queryByText('No patients are being monitored yet.')).not.toBeInTheDocument()
  })

  it('keeps retrying a sign-out that fails when an idle tab is restored', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    fakeClock()
    const auth = fakeAuth(nurse)
    auth.backend.signOut.mockRejectedValueOnce(new Error('storage error'))
    renderApp({ routes: emptyWard, auth, lastActivity: null })
    expect(screen.getByText('Signing out…')).toBeInTheDocument()
    await act(async () => {})
    wait(second)
    expect(auth.backend.signOut).toHaveBeenCalledTimes(2)
    expect(await screen.findByRole('heading', { name: 'Sign in to PulseSync' })).toBeInTheDocument()
  })

  it('closes the warning, and saves the new time, when the clock is set back', async () => {
    await signedIn()
    wait(IDLE_TIMEOUT_MS - 30 * second)
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    act(() => vi.setSystemTime(Date.now() - 60 * minute))
    wait(second)
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(readLastActivity()).toBe(Date.now())
  })

  it('forgets the last input’s time once signed out', async () => {
    await signedIn()
    wait(IDLE_TIMEOUT_MS)
    await screen.findByRole('heading', { name: 'Sign in to PulseSync' })
    expect(readLastActivity()).toBeNull()
  })
})

describe('a reloaded, restored or duplicated tab', () => {
  it('is signed out before showing anything if its last input is too old', async () => {
    fakeClock()
    const { auth } = renderApp({ routes: emptyWard, lastActivity: Date.now() - IDLE_TIMEOUT_MS })
    expect(screen.queryByRole('heading', { name: 'Ward overview' })).not.toBeInTheDocument()
    expect(auth.backend.signOut).toHaveBeenCalledTimes(1)
    expect(await screen.findByRole('status')).toHaveTextContent(notice)
  })

  it('is signed out if no input time was recorded', async () => {
    fakeClock()
    const { auth } = renderApp({ routes: emptyWard, lastActivity: null })
    expect(auth.backend.signOut).toHaveBeenCalledTimes(1)
    expect(await screen.findByRole('heading', { name: 'Sign in to PulseSync' })).toBeInTheDocument()
  })

  it('keeps counting from the saved time rather than starting again', async () => {
    const { auth } = await signedIn({ lastActivity: Date.now() - 10 * minute })
    wait(5 * minute - second)
    expect(auth.backend.signOut).not.toHaveBeenCalled()
    wait(second)
    expect(auth.backend.signOut).toHaveBeenCalled()
  })
})
