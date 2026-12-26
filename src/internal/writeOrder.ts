/** A write that runs, or waits for its turn. */
interface Write<T> {
  about: T
  done: Promise<void>
  /** Rejects it. Only there while it waits. */
  drop?: (reason: Error) => void
}

export interface WriteOrder<T> {
  /**
   * Runs a write when the earlier ones about the same thing are done, and right
   * away if there are none: whoever cancels it after that finds it running.
   *
   * `hold` is called for a write that has to wait, at the time it is asked for.
   * What it returns runs before the write and may refuse it.
   */
  run: <R>(about: T, write: () => Promise<R>, hold?: () => () => Promise<void>) => Promise<R>
  /** Rejects the waiting writes that pass. Returns whether there were any. */
  drop: (passes: (about: T) => boolean, reason: () => Error) => boolean
}

/**
 * Keeps writes of whole files in the order they are asked for.
 *
 * Of two that run side by side either one may be done last. A small file is
 * there before a large one that was saved earlier, which then replaces it, and
 * a removal is done before the save that it was meant for.
 */
export function createWriteOrder<T>(isSame: (a: T, b: T) => boolean): WriteOrder<T> {
  const writes = new Set<Write<T>>()

  return {
    run: async (about, write, hold) => {
      const ahead = [...writes].filter(w => isSame(w.about, about)).map(w => w.done)
      let end!: () => void
      const mine: Write<T> = {
        about,
        done: new Promise((resolve) => {
          end = resolve
        }),
      }
      writes.add(mine)
      try {
        if (ahead.length > 0) {
          const check = hold?.()
          const dropped = new Promise<never>((_, reject) => {
            mine.drop = reject
          })
          await Promise.race([Promise.all(ahead).then(check), dropped])
          mine.drop = undefined
        }
        return await write()
      }
      finally {
        writes.delete(mine)
        end()
      }
    },

    drop: (passes, reason) => {
      const waiting = [...writes].filter(w => w.drop != null && passes(w.about))
      for (const { drop } of waiting) drop?.(reason())
      return waiting.length > 0
    },
  }
}
