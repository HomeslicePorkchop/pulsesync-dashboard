import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AppErrorBoundary } from './AppErrorBoundary'

function Broken(): never {
  throw new Error('broken provider')
}

describe('AppErrorBoundary', () => {
  it('shows its children', () => {
    render(
      <AppErrorBoundary>
        <p>App</p>
      </AppErrorBoundary>,
    )
    expect(screen.getByText('App')).toBeInTheDocument()
  })

  it('replaces a blank screen with a message and a reload, and logs the error', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const reload = vi.fn()
    vi.stubGlobal('location', { ...location, reload })
    onTestFinished(() => {
      vi.unstubAllGlobals()
    })
    render(
      <AppErrorBoundary>
        <Broken />
      </AppErrorBoundary>,
    )
    expect(screen.getByRole('alert')).toHaveTextContent(
      'PulseSync hit an unexpected error. Reload the page to carry on.',
    )
    expect(consoleError.mock.calls.flat()).toContainEqual(
      expect.objectContaining({ message: 'broken provider' }),
    )
    await userEvent.click(screen.getByRole('button', { name: 'Reload' }))
    expect(reload).toHaveBeenCalled()
  })
})
