import { screen, within } from '@testing-library/react'
import { json, renderApp } from '../test/helpers'

describe('ward overview', () => {
  it('lists the wards with their counts, linking to each, without loading patients', async () => {
    const { fetch, live } = renderApp({
      routes: {
        'GET /v1/wards': () =>
          json({
            wards: [
              { name: 'Ward B', patients: 1 },
              { name: 'ICU', patients: 2000 },
            ],
            unassigned: 900,
          }),
      },
    })
    const cards = await screen.findAllByRole('article')
    expect(cards.map((c) => c.getAttribute('aria-label'))).toEqual(['ICU', 'Ward B', 'No ward'])
    expect(cards[0]).toHaveTextContent('ICU 2000')
    expect(within(cards[0]).getByRole('link', { name: 'ICU' })).toHaveAttribute(
      'href',
      '/wards/ICU',
    )
    expect(within(cards[1]).getByRole('link', { name: 'Ward B' })).toHaveAttribute(
      'href',
      '/wards/Ward%20B',
    )
    expect(cards[2]).toHaveTextContent('No ward 900')
    expect(within(cards[2]).getByRole('link', { name: 'No ward' })).toHaveAttribute(
      'href',
      '/unassigned',
    )
    const paths = fetch.mock.calls.map(([r]) => new URL(r.url).pathname)
    expect(paths).not.toContain('/v1/patients')
    expect(live.sockets).toHaveLength(0)
  })

  it('leaves out the "No ward" card when every patient has a ward', async () => {
    renderApp({
      routes: {
        'GET /v1/wards': () => json({ wards: [{ name: 'ICU', patients: 1 }], unassigned: 0 }),
      },
    })
    await screen.findByRole('article', { name: 'ICU' })
    expect(screen.queryByRole('article', { name: 'No ward' })).not.toBeInTheDocument()
  })

  it('names the counts for screen readers', async () => {
    renderApp({
      routes: {
        'GET /v1/wards': () => json({ wards: [{ name: 'ICU', patients: 1 }], unassigned: 2 }),
      },
    })
    expect(await screen.findByRole('heading', { name: 'ICU 1 patient' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'No ward 2 patients' })).toBeInTheDocument()
  })

  it('shows a ward with a blank name as unnamed, without a link to a page it can’t have', async () => {
    renderApp({
      routes: {
        'GET /v1/wards': () => json({ wards: [{ name: '', patients: 3 }], unassigned: 0 }),
      },
    })
    const card = await screen.findByRole('article', { name: 'Unnamed ward' })
    expect(card).toHaveTextContent('3')
    expect(card).toHaveTextContent("can't be shown yet")
    expect(within(card).queryByRole('link')).not.toBeInTheDocument()
  })

  it('shows the wards from an API that doesn’t count patients with no ward', async () => {
    renderApp({
      routes: { 'GET /v1/wards': () => json({ wards: [{ name: 'ICU', patients: 1 }] }) },
    })
    await screen.findByRole('article', { name: 'ICU' })
    expect(screen.queryByRole('article', { name: 'No ward' })).not.toBeInTheDocument()
  })

  it('says when no patients are being monitored', async () => {
    renderApp({ routes: { 'GET /v1/wards': () => json({ wards: [], unassigned: 0 }) } })
    expect(await screen.findByText('No patients are being monitored yet.')).toBeInTheDocument()
  })
})
