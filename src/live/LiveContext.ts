import { createContext, useContext } from 'react'
import { LiveFeed, type LiveFeedOptions } from './LiveFeed'

export type FeedCallbacks = Pick<
  LiveFeedOptions,
  'onData' | 'onStatus' | 'onSubscribed' | 'onRejected'
>

/** Makes live-feed connections for the signed-in user (main.tsx sets the URL, token and socket). */
export type CreateFeed = (callbacks: FeedCallbacks) => LiveFeed

export const LiveContext = createContext<CreateFeed | null>(null)

export function useCreateFeed(): CreateFeed {
  const createFeed = useContext(LiveContext)
  if (!createFeed) throw new Error('useCreateFeed must be used inside a LiveContext provider')
  return createFeed
}
