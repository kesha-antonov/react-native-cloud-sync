import type { ResolveCandidate, ResolveFn } from './types'

/**
 * Resolves by a numeric timestamp inside a JSON value.
 *
 * The common shape by far: values are JSON objects carrying `updatedAt` (or
 * similar), and the newest wins. Candidates that are not JSON, or that lack the
 * field, lose to any that have it - a value you cannot date is not evidence
 * against one you can.
 *
 * ```ts
 * createCloudStore({
 *   providers: ['icloudKV', 'googleDrive'],
 *   writeMode: 'mirror',
 *   resolve: resolveByTimestamp('updatedAt'),
 * })
 * ```
 */
export function resolveByTimestamp(field = 'updatedAt'): ResolveFn {
  return declare(false, (candidates: ResolveCandidate[]): string | null => {
    if (candidates.length === 0) return null

    let best: ResolveCandidate | null = null
    let bestAt = Number.NEGATIVE_INFINITY

    for (const candidate of candidates) {
      const at = timestampOf(candidate.value, field)
      // Strictly greater, so an earlier provider wins a tie - which keeps the
      // result stable rather than flapping between equal copies.
      if (at > bestAt) {
        best = candidate
        bestAt = at
      }
    }

    // Nothing was datable: fall back to preference order rather than guessing.
    if (best == null) return candidates[0].value
    return best.value
  })
}

/** Tags a resolver with whether it reads `modifiedAt` - see {@link ResolveFn.usesModifiedAt}. */
function declare(usesModifiedAt: boolean, fn: (c: ResolveCandidate[]) => string | null): ResolveFn {
  const resolver: ResolveFn = fn
  resolver.usesModifiedAt = usesModifiedAt
  return resolver
}

/** Unknown counts as "uses it": over-fetching is slower, under-fetching is wrong. */
function needsModifiedAt(resolver: ResolveFn): boolean {
  return resolver.usesModifiedAt !== false
}

function timestampOf(value: string, field: string): number {
  try {
    const parsed: unknown = JSON.parse(value)
    if (parsed == null || typeof parsed !== 'object') return Number.NEGATIVE_INFINITY
    const raw = (parsed as Record<string, unknown>)[field]
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw
    // ISO strings are just as common as epoch millis.
    if (typeof raw === 'string') {
      const parsedDate = Date.parse(raw)
      if (!Number.isNaN(parsedDate)) return parsedDate
    }
    return Number.NEGATIVE_INFINITY
  }
  catch {
    return Number.NEGATIVE_INFINITY
  }
}

/** Always takes the first provider that has a value. The default behaviour. */
export const resolveByPreferenceOrder: ResolveFn = declare(false, candidates =>
  candidates.length > 0 ? candidates[0].value : null)

/**
 * Resolves by the *server's* last-modified time rather than a timestamp inside
 * the value.
 *
 * {@link resolveByTimestamp} requires every value to be JSON carrying a field
 * the app remembered to update - a real constraint, and one that silently fails
 * open the day someone writes a plain string or forgets to bump `updatedAt`.
 * Both CloudKit (`modified.timestamp`) and Drive (`modifiedTime`) already
 * report a modification time, one query parameter away, so this orders on that
 * instead and works on payloads the app never had to instrument.
 *
 * The catch, and the reason this is not the default: `NSUbiquitousKeyValueStore`
 * exposes no per-key timestamp at all, so an `icloudKV` candidate never carries
 * one. Pass `fallback` to say what should happen then - by default an undated
 * candidate loses to any dated one, and preference order breaks a tie among
 * undated ones.
 *
 * Read repair is more careful with it: the server dates a copy anew, so one is
 * written only when every provider with timestamps has answered.
 *
 * ```ts
 * createCloudStore({
 *   providers: ['cloudKit', 'googleDrive'],   // both report server time
 *   writeMode: 'mirror',
 *   resolve: resolveByModifiedAt(),
 * })
 * ```
 */
export function resolveByModifiedAt(
  options: { fallback?: ResolveFn } = {}
): ResolveFn {
  const fallback = options.fallback ?? resolveByPreferenceOrder

  return declare(true, (candidates: ResolveCandidate[]): string | null => {
    if (candidates.length === 0) return null

    const dated = candidates.filter(
      (c): c is ResolveCandidate & { modifiedAt: number } =>
        typeof c.modifiedAt === 'number' && Number.isFinite(c.modifiedAt)
    )

    // Nothing reported a server time - every candidate came from a provider
    // that does not track one. Guessing here would be worse than deferring.
    if (dated.length === 0) return fallback(candidates)

    let best = dated[0]
    // Strictly greater, so an earlier provider wins a tie and the result stays
    // stable rather than flapping between equal copies.
    for (const candidate of dated) if (candidate.modifiedAt > best.modifiedAt) best = candidate

    return best.value
  })
}

/**
 * Resolves by merging JSON arrays across every candidate - the union of
 * elements, not a winner-take-all pick.
 *
 * The case {@link resolveByTimestamp} and {@link resolveByModifiedAt} do not
 * cover: a list of favorited item ids, a set of dismissed-tip ids, anything
 * where two devices adding *different* elements between syncs should both
 * survive rather than one write clobbering the other.
 *
 * Deletions do not propagate. Removing an element on one device and syncing
 * does not remove it from the merged result, because nothing in a plain union
 * distinguishes "never added" from "removed" - a plain array carries no
 * tombstones. Track removals yourself (a separate `removedIds` set, synced the
 * same way) if that matters for your data.
 *
 * A candidate that is not valid JSON, or whose JSON is not an array, is
 * dropped rather than treated as empty - a value you cannot read as a list is
 * not evidence that the list is empty. If every candidate drops out this way,
 * falls back to preference order rather than returning `[]` and reading as
 * "nothing favorited" on every device.
 *
 * Elements are deduplicated and ordered by first appearance across candidates
 * in provider order, so the merged result is stable rather than reshuffling on
 * every resolve. When two candidates hold the "same" element with different
 * fields (an object whose non-key fields differ), the first-seen copy wins -
 * this merges *membership*, not per-element conflicts. Primitives are
 * deduplicated by value; supply `key` for arrays of objects. An element for
 * which `key` gives no string or number, or throws, is compared as a whole, so
 * elements without an id are not taken for one another.
 *
 * ```ts
 * createCloudStore({
 *   providers: ['icloudKV', 'googleDrive'],
 *   writeMode: 'mirror',
 *   resolve: resolveByUnion({ key: item => item.id }),
 * })
 * ```
 */
export function resolveByUnion<T = unknown>(
  options: { key?: (item: T) => string | number } = {}
): ResolveFn {
  const identify = (item: T): string => {
    const id = idOf(item, options.key)
    return id == null ? `json:${JSON.stringify(item)}` : `${typeof id}:${id}`
  }

  return declare(false, (candidates: ResolveCandidate[]): string | null => {
    if (candidates.length === 0) return null

    const merged = new Map<string, T>()
    let sawArray = false

    for (const candidate of candidates) {
      const items = arrayOf<T>(candidate.value)
      if (items == null) continue
      sawArray = true
      for (const item of items) {
        const id = identify(item)
        if (!merged.has(id)) merged.set(id, item)
      }
    }

    // Nothing was a readable array: defer to preference order rather than
    // manufacturing an empty list.
    if (!sawArray) return candidates[0].value

    return JSON.stringify([...merged.values()])
  })
}

/** What the app's `key` calls the element, or null when it has no name for it. */
function idOf<T>(item: T, key: ((item: T) => string | number) | undefined): string | number | null {
  if (key == null) return null
  try {
    const id: unknown = key(item)
    return typeof id === 'string' || (typeof id === 'number' && !Number.isNaN(id)) ? id : null
  }
  catch {
    // Written for other elements than this one, which may come from an old version of the app.
    return null
  }
}

function arrayOf<T>(value: string): T[] | null {
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? (parsed as T[]) : null
  }
  catch {
    return null
  }
}

/**
 * Tries each resolver in turn and takes the first non-null answer.
 *
 * Only resolvers that can return `null` for a non-empty candidate list let a
 * later one run. {@link resolveByModifiedAt} never does - with nothing dated it
 * defers to its own `fallback` - so for "server time where the provider
 * reports it, an embedded timestamp where it does not", pass the second one as
 * that fallback instead:
 *
 * ```ts
 * resolveByModifiedAt({ fallback: resolveByTimestamp('updatedAt') })
 * ```
 */
export function resolveFirstOf(...resolvers: ResolveFn[]): ResolveFn {
  return declare(resolvers.some(needsModifiedAt), (candidates: ResolveCandidate[]): string | null => {
    for (const resolve of resolvers) {
      const answer = resolve(candidates)
      if (answer != null) return answer
    }
    return null
  })
}
