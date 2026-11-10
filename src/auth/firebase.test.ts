vi.mock('firebase/app', () => ({ initializeApp: vi.fn(() => ({})) }))
vi.mock('firebase/auth', () => ({
  browserSessionPersistence: { type: 'SESSION' },
  initializeAuth: vi.fn(() => ({ currentUser: null })),
  onAuthStateChanged: vi.fn(),
  signInWithEmailAndPassword: vi.fn(),
  signOut: vi.fn(),
}))

describe('firebaseAuthBackend', () => {
  it('keeps the session only for the tab, so closing it signs out', async () => {
    // The test setup already loaded ./firebase with the real SDK; load it again with the mocks.
    vi.resetModules()
    const { firebaseAuthBackend } = await import('./firebase')
    const { browserSessionPersistence, initializeAuth } = await import('firebase/auth')
    firebaseAuthBackend({ apiKey: 'k' })
    expect(initializeAuth).toHaveBeenCalledWith(expect.anything(), {
      persistence: browserSessionPersistence,
    })
  })
})
