import '@testing-library/jest-dom/vitest'
import { checkNoUnexpectedRequests } from './helpers'

afterEach(checkNoUnexpectedRequests)
