import { useEffect, useState, type ReactNode } from 'react'
import { useCreateFeed } from './LiveContext'
import { LiveSession, LiveSessionContext } from './LiveSession'

/**
 * Holds the session's live feed: connected while this is mounted, which is
 * while a user is signed in (RequireAuth renders it), and closed when they
 * sign out, by hand or when idle.
 */
export function LiveSessionProvider({ children }: { children: ReactNode }) {
  const createFeed = useCreateFeed()
  const [session] = useState(() => new LiveSession(createFeed))

  useEffect(() => {
    session.start()
    return () => session.stop()
  }, [session])

  return <LiveSessionContext.Provider value={session}>{children}</LiveSessionContext.Provider>
}
