import { CloudSyncError, ErrorCode } from '../errors'

/** The app's storage. Both methods answer at once. */
interface SyncStorage {
  getString: (key: string) => string | null | undefined
  set: (key: string, value: string) => void
}

export interface GuardedStorage {
  /** Whether it could be read so far. Until then it gives what this run has put there, and nothing goes any further. */
  isOpen: () => boolean
  /**
   * Reads it, if that was not possible before. Returns true when it is this
   * call that has done it: from then on it gives what an earlier run has left,
   * and what this one has put there since is for the caller to add.
   */
  open: () => boolean
  /** What is stored under one of the keys, or null: there is nothing, or it cannot be read. */
  get: (key: string) => string | null
  set: (key: string, value: string) => void
  /** Once more for what the storage has refused so far. */
  retry: () => void
}

/**
 * Lets the store use a storage that belongs to the app and can fail: it is
 * full, it is locked along with the device, or it turns out to be asynchronous.
 *
 * None of that may surface in the middle of a write. A value that has reached
 * the server would be reported as refused, and a flush or an account switch
 * would stop half way. So no method throws. What cannot be written is kept in
 * memory, where this run goes on with it, and `onFailure` hears of it once,
 * until the storage has worked again.
 *
 * What was never readable in this run is not written over. It may be the queue
 * of an earlier one. Nor does it turn up half way through a change to the
 * queue, only when it is asked for with `open`.
 */
export function guardStorage(
  storage: SyncStorage,
  keys: string[],
  onFailure: (e: CloudSyncError) => void
): GuardedStorage {
  /** The values as this run knows them. */
  const known = new Map<string, string | null>()
  /** The keys whose known value the storage does not have. */
  const unsaved = new Set<string>()
  let isOpen = false
  let failing = false

  function failed(what: string, cause: unknown): void {
    if (failing) return
    failing = true
    onFailure(new CloudSyncError(
      ErrorCode.UNKNOWN,
      `[RNCloudSync] outboxStorage could not be ${what}. Queued writes are kept in memory until it `
      + `works, and are lost if the app is closed before.`,
      { cause }
    ))
  }

  function worked(): void {
    if (unsaved.size === 0) failing = false
  }

  function read(key: string): string | null {
    const raw: unknown = storage.getString(key) ?? null
    if (raw !== null && typeof raw !== 'string')
      throw new TypeError(`getString must return a string at once, not ${describe(raw)}.`)
    return raw
  }

  function set(key: string, value: string): void {
    known.set(key, value)
    unsaved.add(key)
    if (!isOpen) return
    try {
      const answer = storage.set(key, value) as unknown
      if (isPromise(answer)) {
        // Whatever becomes of it, nobody can tell when it is done.
        void Promise.resolve(answer).catch(() => undefined)
        throw new TypeError('set must be done when it returns, not give a promise.')
      }
      unsaved.delete(key)
      worked()
    }
    catch (e) {
      failed('written', e)
    }
  }

  return {
    isOpen: () => isOpen,
    open: () => {
      if (isOpen) return false
      try {
        const found = keys.map((key): [string, string | null] => [key, read(key)])
        for (const [key, value] of found) known.set(key, value)
        unsaved.clear()
        isOpen = true
        worked()
      }
      catch (e) {
        failed('read', e)
      }
      return isOpen
    },
    get: (key) => {
      if (isOpen && !unsaved.has(key))
        try {
          known.set(key, read(key))
          worked()
        }
        catch (e) {
          failed('read', e)
        }
      return known.get(key) ?? null
    },
    set,
    retry: () => {
      for (const key of [...unsaved]) set(key, known.get(key)!)
    },
  }
}

function isPromise(value: unknown): boolean {
  return value != null && typeof (value as { then?: unknown }).then === 'function'
}

function describe(value: unknown): string {
  return isPromise(value) ? 'a promise' : `a value of type ${typeof value}`
}
