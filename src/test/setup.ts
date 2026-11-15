import '@testing-library/jest-dom/vitest'
import { checkNoUnexpectedRequests } from './helpers'
import './fakeMatchMedia'

afterEach(checkNoUnexpectedRequests)
// The idle clock lives in session storage; don't let it carry over between tests.
afterEach(() => sessionStorage.clear())

vi.mock('uplot', () => import('./fakeUplot'))
