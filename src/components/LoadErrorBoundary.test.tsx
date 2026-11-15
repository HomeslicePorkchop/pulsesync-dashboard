import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { LoadErrorBoundary } from './LoadErrorBoundary'

function Broken(): never {
  throw new Error('Failed to fetch dynamically imported module')
}

describe('LoadErrorBoundary', () => {
  it('shows its children', () => {
    render(
      <LoadErrorBoundary what="the vitals">
        <p>Charts</p>
      </LoadErrorBoundary>,
    )
    expect(screen.getByText('Charts')).toBeInTheDocument()
  })

  it('says what couldn’t load, and offers to reload, if they fail', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const reload = vi.fn()
    vi.stubGlobal('location', { ...location, reload })
    onTestFinished(() => {
      vi.unstubAllGlobals()
    })
    render(
      <div>
        <h1>Ada</h1>
        <LoadErrorBoundary what="the vitals">
          <Broken />
        </LoadErrorBoundary>
      </div>,
    )
    expect(screen.getByRole('alert')).toHaveTextContent(
      "Couldn't load the vitals. Reload the page to try again.",
    )
    expect(screen.getByRole('heading', { name: 'Ada' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Reload' }))
    expect(reload).toHaveBeenCalled()
  })
})
