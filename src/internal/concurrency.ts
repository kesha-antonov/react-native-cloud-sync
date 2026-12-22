/** Reads in flight at once against a provider with no batch endpoint. */
export const READ_CONCURRENCY = 6

/**
 * Writes in flight at once against a provider with no batch endpoint.
 *
 * Lower than reads: Drive throttles sustained writes to about three a second
 * per account, and going past that only turns writes into rate-limit retries.
 */
export const WRITE_CONCURRENCY = 3

/**
 * `Promise.all(items.map(fn))` with at most `limit` calls in flight.
 *
 * Results keep the order of `items`. After the first failure nothing new is
 * started, but the calls already running are waited for before rejecting: a
 * caller that releases a lock on rejection must not have a request from the
 * failed batch still in flight behind it.
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const out = new Array<R>(items.length)
  const errors: unknown[] = []
  let next = 0

  async function worker(): Promise<void> {
    while (next < items.length && errors.length === 0) {
      const index = next
      next += 1
      try {
        out[index] = await fn(items[index], index)
      }
      catch (e) {
        errors.push(e)
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  if (errors.length > 0) throw errors[0]
  return out
}

/** Splits `items` into runs of at most `size`. An empty list gives no runs. */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}
