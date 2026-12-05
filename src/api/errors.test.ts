import { ApiError, AuthTokenError, PagingError } from './client'
import { describeError, isAccessError } from './errors'

describe('describeError', () => {
  it.each([
    [new ApiError(401, 'unauthenticated', 'x'), 'Your session was rejected.'],
    [new ApiError(403, 'forbidden', 'x'), "isn't on the PulseSync staff list"],
    [new ApiError(429, undefined, 'x'), 'Too many requests.'],
    [new ApiError(503, 'unavailable', 'x'), "can't check sign-ins right now"],
    [new ApiError(503, 'busy', 'x'), 'The server is busy.'],
    [new ApiError(500, 'internal', 'x'), "couldn't handle the request (500)"],
    [new AuthTokenError(new Error('x')), "Couldn't refresh your sign-in."],
    [new TypeError('Failed to fetch'), "The PulseSync API didn't respond."],
    [new PagingError('x'), "The server's list never came to an end"],
  ])('describes %o', (error, expected) => {
    const message = describeError(error)
    expect(message).toContain(expected)
    expect(message).not.toMatch(/\bx\b|Failed to fetch/)
  })
})

it.each([
  [
    new ApiError(429, undefined, 'x', 30_000),
    'Too many requests. Wait 30 seconds, then try again.',
  ],
  [new ApiError(429, undefined, 'x', 1_000), 'Wait 1 second, then try again.'],
  [new ApiError(429, undefined, 'x', 0), 'Too many requests. Try again shortly.'],
  [new ApiError(429, undefined, 'x'), 'Too many requests. Try again shortly.'],
  [new ApiError(503, 'busy', 'x', 2_500), 'The server is busy. Wait 3 seconds, then try again.'],
])('says how long to wait: %o', (error, expected) => {
  expect(describeError(error)).toContain(expected)
})

describe('isAccessError', () => {
  it.each([
    [new ApiError(401, undefined, 'x'), true],
    [new ApiError(403, undefined, 'x'), true],
    [new ApiError(503, undefined, 'x'), false],
    [new AuthTokenError(new Error('x')), false],
    [new Error('x'), false],
  ])('%o: %s', (error, expected) => {
    expect(isAccessError(error)).toBe(expected)
  })
})
