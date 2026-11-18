import { screen } from '@testing-library/react'
import { emptyHistoryRoutes, json, renderApp } from '../test/helpers'

// As when the section's file can't be fetched, e.g. replaced by a deploy.
vi.mock('../history/PatientHistorySection', () => {
  throw new Error('Failed to fetch dynamically imported module')
})

it('keeps the patient page when the vitals section can’t be loaded', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  renderApp({
    path: '/patients/p1',
    routes: {
      ...emptyHistoryRoutes('p1', 'ICU'),
      'GET /v1/patients/p1': () =>
        json({ id: 'p1', display_name: 'Ada', ward: 'ICU', device_ids: ['d1'] }),
    },
  })
  expect(await screen.findByRole('alert')).toHaveTextContent(
    "Couldn't load the vitals. Reload the page to try again.",
  )
  expect(screen.getByRole('heading', { name: 'Ada' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument()
})
