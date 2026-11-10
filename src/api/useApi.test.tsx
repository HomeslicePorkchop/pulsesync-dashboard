import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { ApiContext } from './ApiContext'
import type { ApiClient } from './client'
import { useApi } from './useApi'

const wrapper = ({ children }: { children: ReactNode }) => (
  <ApiContext.Provider value={{} as ApiClient}>{children}</ApiContext.Provider>
)

describe('useApi', () => {
  it('says it was reloaded only for the key that was', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {}) // the failures are logged
    const load = vi.fn(async () => {
      throw new Error('down')
    })
    const { result, rerender } = renderHook(({ id }) => useApi(id, load), {
      wrapper,
      initialProps: { id: 'patient:a' },
    })
    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.reloaded).toBe(false)
    act(() => result.current.reload())
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.reloaded).toBe(true)
    // Same component, another patient (only the route's :id changed).
    rerender({ id: 'patient:b' })
    await waitFor(() => expect(load).toHaveBeenCalledTimes(3))
    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.reloaded).toBe(false)
  })
})
