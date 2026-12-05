import { act } from '@testing-library/react'
import type { CreateFeed } from '../live/LiveContext'
import { LiveFeed, type LiveSocket } from '../live/LiveFeed'

/** A WebSocket the test drives: open it, send it server messages, close it. */
export class FakeSocket implements LiveSocket {
  readyState = 0
  onopen: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  /** What the client sent, parsed. */
  readonly sent: unknown[] = []
  closedWith: number | null = null
  readonly url: string

  constructor(url: string) {
    this.url = url
  }

  send(data: string) {
    if (this.readyState !== 1) throw new Error('send on a socket that is not open')
    this.sent.push(JSON.parse(data))
  }

  /** Like a browser, a client-side close still fires onclose (later), if a handler is set. */
  close(code = 1000, reason = '') {
    this.readyState = 3
    this.closedWith = code
    const onclose = this.onclose
    if (onclose) queueMicrotask(() => onclose(new CloseEvent('close', { code, reason })))
  }

  /** The server accepts the connection. */
  open() {
    act(() => {
      this.readyState = 1
      this.onopen?.(new Event('open'))
    })
  }

  /** The server sends a LiveEvent, as protojson. */
  receive(event: unknown) {
    act(() => {
      this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(event) }))
    })
  }

  /** The server closes the connection. */
  serverClose(code: number, reason = '') {
    act(() => {
      this.readyState = 3
      this.onclose?.(new CloseEvent('close', { code, reason }))
    })
  }
}

/**
 * A CreateFeed whose sockets are FakeSockets, with tokens from `getToken`.
 * Subscribes go out at once unless `subscribeIntervalMs` says otherwise.
 */
export function fakeLive(
  getToken: (forceRefresh?: boolean) => Promise<string | null>,
  { subscribeIntervalMs = 0 } = {},
) {
  const sockets: FakeSocket[] = []
  const createFeed: CreateFeed = (callbacks) =>
    new LiveFeed({
      url: 'ws://api.test/v1/live',
      getToken,
      ...callbacks,
      createSocket: (url) => {
        const socket = new FakeSocket(url)
        sockets.push(socket)
        return socket
      },
      random: () => 0.5,
      subscribeIntervalMs,
    })
  return {
    createFeed,
    sockets,
    get socket() {
      return sockets[sockets.length - 1]
    },
  }
}
