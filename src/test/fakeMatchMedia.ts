/**
 * Stands in for matchMedia, which jsdom lacks: only the colour scheme
 * matters here, and tests can switch it with setDarkMode.
 */
let dark = false
const listeners = new Set<() => void>()

export function setDarkMode(value: boolean) {
  dark = value
  for (const listener of listeners) listener()
}

window.matchMedia = (query: string) =>
  ({
    media: query,
    get matches() {
      return query === '(prefers-color-scheme: dark)' && dark
    },
    addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
  }) as unknown as MediaQueryList

afterEach(() => {
  dark = false
  listeners.clear()
})
