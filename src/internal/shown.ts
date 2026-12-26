import type { Unsubscribe } from '../types'

/**
 * What a hook shows for one owner: a user, and a key or a prefix of theirs. The
 * next owner gets a new one, so an answer that comes late cannot end up under
 * somebody else's name. State of the component would be one for all of them, to
 * be reset while rendering. React takes that back when a less urgent change of
 * the same state was still waiting, and what the reset had cleared is on screen
 * again.
 */
export interface Shown<S extends object> {
  readonly get: () => S
  readonly set: (change: Partial<S>) => void
  /**
   * Called before something is asked for, about one key or about all of it. What
   * it returns says whether nothing newer has begun since, so that the answer
   * still counts.
   */
  readonly begin: (about?: string) => () => boolean
  readonly follow: (listener: () => void) => Unsubscribe
  /** Whether it is on screen. True only after the first effects of the component have run. */
  readonly isFollowed: () => boolean
}

export function createShown<S extends object>(first: S): Shown<S> {
  let state = first
  const latest = new Map<string | undefined, number>()
  const listeners = new Set<() => void>()
  return {
    get: () => state,
    set: (change) => {
      const names = Object.keys(change) as (keyof S)[]
      if (names.every(name => Object.is(state[name], change[name]))) return
      state = { ...state, ...change }
      for (const listener of [...listeners]) listener()
    },
    begin: (about) => {
      const mine = (latest.get(about) ?? 0) + 1
      latest.set(about, mine)
      return () => latest.get(about) === mine
    },
    follow: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    isFollowed: () => listeners.size > 0,
  }
}
