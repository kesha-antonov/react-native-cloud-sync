import {
  batchError, CloudSyncError, ErrorCode, isCloudSyncError, isRetryable, normalizeError, requiresUserAction,
  type BatchFailure,
} from '../errors'
import { mapLimit, READ_CONCURRENCY, WRITE_CONCURRENCY } from './concurrency'
import { isTimeout } from './timeout'

/**
 * How often a batch read is made again without the keys it could not read. Each
 * failure names those it was about, so once is normally enough.
 */
export const READ_ROUNDS = 3

/**
 * Writes that may fail in a row for a reason that is not their own before the
 * rest is given up. Not at the first: on a poor connection others still get
 * through, and the app may have another token by the next one.
 */
const MAX_FAILED_WRITES = 2 * WRITE_CONCURRENCY

/**
 * Whether a failure says something about the whole call, so that every other
 * key of a batch would meet it as well: the network, the account, a rate limit.
 */
export function isAboutTheCall(e: unknown): boolean {
  if (isRetryable(e) || requiresUserAction(e)) return true
  return isCloudSyncError(e) && (e.code === ErrorCode.UNSUPPORTED_PLATFORM || e.code === ErrorCode.CANCELLED)
}

/**
 * Reads many keys with a request for each, a few at a time.
 *
 * A key that cannot be read for a reason of its own, such as a value that is
 * too large, does not stop the others: the rejection lists such keys in
 * `failures`. A failure that is about the whole call rejects as it is.
 */
export async function readEach<T>(
  keys: readonly string[],
  read: (key: string) => Promise<T | null>,
  provider: string
): Promise<(T | null)[]> {
  const failures: BatchFailure[] = []
  const values = await mapLimit(keys, READ_CONCURRENCY, async (key) => {
    try {
      return await read(key)
    }
    catch (e) {
      const error = normalizeError(e, provider)
      if (isAboutTheCall(error)) throw error
      failures.push({ key, error })
      return null
    }
  })
  if (failures.length > 0) throw batchError(failures)
  return values
}

/**
 * Writes or removes many keys with a request for each, a few at a time.
 *
 * The rejection names every key that failed, in the order given, and also those
 * that were not tried any more: with the server throttling, or nothing getting
 * through to it, each of them would only add to that, or take a timeout of its
 * own.
 */
export async function writeEach<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  write: (item: T) => Promise<void>,
  provider: string
): Promise<void> {
  let inARow = 0
  let givenUp: CloudSyncError | null = null
  const errors = await mapLimit(items, WRITE_CONCURRENCY, async (item) => {
    if (givenUp != null) return givenUp
    try {
      await write(item)
      inARow = 0
      return null
    }
    catch (e) {
      const error = normalizeError(e, provider)
      // There may be room for a smaller one, or for what takes the place of a larger one.
      inARow = isAboutTheCall(error) && error.code !== ErrorCode.QUOTA_EXCEEDED ? inARow + 1 : 0
      if (error.code === ErrorCode.RATE_LIMITED || inARow >= MAX_FAILED_WRITES) givenUp ??= notTried(error, provider)
      return error
    }
  })
  const failures = items.flatMap((item, i): BatchFailure[] => {
    const error = errors[i]
    return error == null ? [] : [{ key: keyOf(item), error }]
  })
  if (failures.length > 0) throw batchError(failures)
}

/** What the rest of a batch fails with once `error` has ended it. */
function notTried(error: CloudSyncError, provider: string): CloudSyncError {
  // A write that ran out of time may have arrived. These have surely not.
  if (!isTimeout(error)) return error
  return new CloudSyncError(
    ErrorCode.NETWORK_UNAVAILABLE,
    `[RNCloudSync] Not sent, as ${provider} had stopped answering.`,
    { provider, cause: error }
  )
}
