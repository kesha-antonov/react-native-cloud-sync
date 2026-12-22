import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type { CloudStore } from './store'
import { normalizeError, type CloudSyncError } from './errors'
import { hasOwn, setOwn } from './internal/records'
import type {
  AccountChangeEvent,
  AccountStatus,
  CloudProvider,
  OutboxEntry,
  RemoteChangeEvent,
} from './types'

/**
 * React bindings.
 *
 * A separate entry point (`react-native-cloud-sync/hooks`) so the main one
 * stays free of a React import - the store is usable from a saga, a background
 * task or a plain module, and none of those should pull in a renderer.
 *
 * These exist because every app was writing the same three of them, and each
 * one has the same two bugs: a response that arrives after the key changed
 * overwrites the newer one, and a `setState` after unmount. Both are handled
 * here once.
 */

export interface UseCloudItemResult<T> {
  value: T | null
  /** True until the first read settles, and during an explicit `refresh()`. */
  loading: boolean
  /** The last read or write failure, or null. Cleared by the next success. */
  error: CloudSyncError | null
  /** Writes through to the store and updates local state optimistically. */
  setValue: (next: T) => Promise<void>
  remove: () => Promise<void>
  /** Re-reads from the store. */
  refresh: () => Promise<void>
}

export interface UseCloudItemOptions<T> {
  /** Returned while loading, and when the key does not exist. Default null. */
  initialValue?: T | null
  /**
   * How the stored string becomes a `T`. Defaults to `JSON.parse`.
   *
   * Pass identity functions for a plain string value.
   */
  parse?: (raw: string) => T
  serialize?: (value: T) => string
  /**
   * Re-read when another device changes this key. Default true.
   *
   * This is the whole reason the store exposes `onRemoteChange`: without it a
   * screen shows whatever it read when it mounted, and the second device's edit
   * appears only after a manual pull-to-refresh.
   */
  watch?: boolean
}

/**
 * Binds one key to component state.
 *
 * ```tsx
 * const { value, setValue, loading } = useCloudItem<Settings>(store, 'settings')
 * ```
 */
export function useCloudItem<T = unknown>(
  store: CloudStore,
  key: string,
  options: UseCloudItemOptions<T> = {}
): UseCloudItemResult<T> {
  const {
    initialValue = null,
    parse = JSON.parse as (raw: string) => T,
    serialize = JSON.stringify as (value: T) => string,
    watch = true,
  } = options

  const [value, setLocalValue] = useState<T | null>(initialValue)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<CloudSyncError | null>(null)

  // A different key or store: what is on screen belongs to the previous one.
  // Reset while rendering, not in an effect, so it is never painted under the
  // new key's name.
  const [owner, setOwner] = useState({ store, key })
  if (owner.store !== store || owner.key !== key) {
    setOwner({ store, key })
    setLocalValue(initialValue)
    setLoading(true)
    setError(null)
  }

  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  /**
   * Increments on every read. A response whose ticket is stale - because the
   * key changed, or a refresh overtook it - is dropped instead of being written
   * into state, which is how these hooks usually end up showing another key's
   * value.
   */
  const ticket = useRef(0)

  // Held in a ref so `read` does not change identity every render and restart
  // the effect below on each one.
  const parseRef = useRef(parse)
  parseRef.current = parse
  const serializeRef = useRef(serialize)
  serializeRef.current = serialize

  /** What the component shows now. A write can outlive the key it was made for. */
  const shown = useRef({ store, key })
  shown.current = { store, key }
  const isShown = useCallback(
    (): boolean => mounted.current && shown.current.store === store && shown.current.key === key,
    [store, key]
  )

  /**
   * Writes made through this hook that have not settled yet. Kept per store and
   * key, since the hook can move on to another key and back while one runs.
   */
  const writes = useRef(new WeakMap<CloudStore, Map<string, Set<Promise<void>>>>())
  const runningWrites = useCallback((): Set<Promise<void>> => {
    let ofStore = writes.current.get(store)
    if (ofStore == null) {
      ofStore = new Map<string, Set<Promise<void>>>()
      writes.current.set(store, ofStore)
    }
    let ofKey = ofStore.get(key)
    if (ofKey == null) ofStore.set(key, ofKey = new Set())
    return ofKey
  }, [store, key])

  const read = useCallback(async (quiet = false, keepError = false): Promise<void> => {
    if (!isShown()) return
    const mine = ticket.current + 1
    ticket.current = mine
    if (!quiet) setLoading(true)

    try {
      const raw = await store.getItem(key)
      if (!isShown() || ticket.current !== mine) return
      setLocalValue(raw == null ? null : parseRef.current(raw))
      if (!keepError) setError(null)
    }
    catch (e) {
      if (!isShown() || ticket.current !== mine) return
      // The value is deliberately left as-is rather than cleared: a failed read
      // is not evidence the key is gone, and blanking the screen on a network
      // blip is worse than showing what was last known alongside the error.
      setError(normalizeError(e))
    }
    finally {
      if (isShown() && ticket.current === mine) setLoading(false)
    }
  }, [store, key, isShown])

  /**
   * Reads again once this hook's own writes have settled. A read that runs
   * alongside one returns the value from before it, and would put that back on
   * screen for good: nothing reads again when the write lands.
   */
  const reread = useCallback(async (quiet: boolean, keepError = false): Promise<void> => {
    const running = runningWrites()
    while (isShown() && running.size > 0) await Promise.allSettled([...running])
    await read(quiet, keepError)
  }, [read, isShown, runningWrites])

  const refresh = useCallback((): Promise<void> => reread(false), [reread])

  useEffect(() => {
    void reread(false)
  }, [reread])

  useEffect(() => {
    if (!watch) return
    return store.onRemoteChange((e) => {
      // An empty `keys` list means "something changed but the provider could
      // not say what" - an account or quota event. Re-read rather than assume
      // it was not us.
      if (e.keys.length > 0 && !e.keys.includes(key)) return
      void reread(true)
    })
  }, [store, key, watch, reread])

  /** Shows the new value at once, then writes it. */
  const write = useCallback(async (next: T | null, send: () => Promise<void>): Promise<void> => {
    if (isShown()) {
      // Optimistic: the store queues retryable failures, so the write usually
      // lands eventually even when this call rejects. Reverting on error would
      // discard a value the outbox is still going to deliver.
      setLocalValue(next)
      // Invalidate any read in flight, so its older answer cannot land on top.
      // That read's `finally` will no longer clear `loading`, so clear it here:
      // the local value is now the current one.
      ticket.current += 1
      setLoading(false)
    }
    const running = runningWrites()
    const sent = send()
    running.add(sent)
    try {
      await sent
      if (isShown()) setError(null)
    }
    catch (e) {
      running.delete(sent)
      if (isShown()) setError(normalizeError(e))
      // A refused removal is not queued either: the value is still there.
      if (next === null) void reread(true, true)
      throw e
    }
    finally {
      running.delete(sent)
    }
  }, [isShown, runningWrites, reread])

  const setValue = useCallback(
    (next: T): Promise<void> => write(next, async () => await store.setItem(key, serializeRef.current(next))),
    [store, key, write]
  )

  const remove = useCallback(
    (): Promise<void> => write(null, async () => await store.removeItem(key)),
    [store, key, write]
  )

  return { value, loading, error, setValue, remove, refresh }
}

export interface UseCloudItemsResult<T> {
  /**
   * Parsed value per key. A key mapped to `null` was fetched and does not
   * exist; a key absent from this object has not been fetched yet.
   */
  values: Record<string, T | null>
  /** True only during the initial fetch of `keys`, and during an explicit `refresh()`. */
  loading: boolean
  /** The last read or write failure, or null. Cleared by the next success. */
  error: CloudSyncError | null
  /** Writes through to the store and updates local state optimistically. */
  setValue: (key: string, next: T) => Promise<void>
  remove: (key: string) => Promise<void>
  /** Re-fetches every key currently tracked. */
  refresh: () => Promise<void>
}

export interface UseCloudItemsOptions<T> {
  parse?: (raw: string) => T
  serialize?: (value: T) => string
  /**
   * Re-fetch a key when another device changes it. Default true.
   *
   * An event naming no keys (an account or quota event) re-fetches every
   * tracked key, same as `useCloudItem`.
   */
  watch?: boolean
}

/**
 * Binds a list of keys to component state with one batched `multiGet`.
 *
 * The multi-key sibling of `useCloudItem` - a screen with many cloud-backed
 * records (a list, one key per item) otherwise ends up calling `useCloudItem`
 * once per row: one `getItem` and one `onRemoteChange` subscription each,
 * instead of a single batched read.
 *
 * Only ever fetches keys it does not already hold an answer for. Mount,
 * `refresh()`, and a matching remote-change event all fetch normally, but a
 * key merely joining the tracked list - because a caller like
 * `useCloudCollection` just added it after a local write - is never
 * re-fetched on that account alone, so a slow fetch elsewhere in the list
 * can't land a stale value on top of a write that already resolved locally.
 *
 * ```tsx
 * const { values, setValue } = useCloudItems<Note>(store, noteIds)
 * ```
 */
export function useCloudItems<T = unknown>(
  store: CloudStore,
  keys: string[],
  options: UseCloudItemsOptions<T> = {}
): UseCloudItemsResult<T> {
  const {
    parse = JSON.parse as (raw: string) => T,
    serialize = JSON.stringify as (value: T) => string,
    watch = true,
  } = options

  const [values, setValuesState] = useState<Record<string, T | null>>({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<CloudSyncError | null>(null)

  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const parseRef = useRef(parse)
  parseRef.current = parse
  const serializeRef = useRef(serialize)
  serializeRef.current = serialize

  const storeRef = useRef(store)
  storeRef.current = store
  const isShown = useCallback((): boolean => mounted.current && storeRef.current === store, [store])

  const keysRef = useRef(keys)
  keysRef.current = keys
  const keysSignature = JSON.stringify(keys)

  // Latest values alongside the state, so effects can read "do we already
  // have this key" without taking `values` itself as a dependency.
  const valuesRef = useRef<Record<string, T | null>>(values)
  const setValues = useCallback(
    (updater: (prev: Record<string, T | null>) => Record<string, T | null>): void => {
      setValuesState((prev) => {
        const next = updater(prev)
        valuesRef.current = next
        return next
      })
    },
    []
  )

  // Per-key ticket, not one shared counter: two fetches for disjoint keys
  // run concurrently (an initial load still in flight plus a remote event for
  // a key that just appeared), and a shared ticket would let the second
  // invalidate the first's unrelated result.
  const keyTicket = useRef<Map<string, number>>(new Map())

  /**
   * Keys with a write of ours still running, and those of them somebody asked to
   * fetch meanwhile. Such a fetch would return the value from before the write
   * and put it back on screen, so it waits for the write.
   */
  const writes = useRef(new WeakMap<CloudStore, { running: Map<string, number>; refetch: Set<string> }>())
  const writesOfStore = useCallback((): { running: Map<string, number>; refetch: Set<string> } => {
    let ofStore = writes.current.get(store)
    if (ofStore == null) writes.current.set(store, ofStore = { running: new Map(), refetch: new Set() })
    return ofStore
  }, [store])
  const bump = (key: string): number => {
    const next = (keyTicket.current.get(key) ?? 0) + 1
    keyTicket.current.set(key, next)
    return next
  }

  // Another store holds other data, perhaps another user's. None of it stays.
  const hasLoadedOnce = useRef(false)
  const loadTicket = useRef(0)
  const [owner, setOwner] = useState(store)
  if (owner !== store) {
    setOwner(store)
    setValuesState({})
    setLoading(true)
    setError(null)
    valuesRef.current = {}
    hasLoadedOnce.current = false
  }

  const fetchKeys = useCallback(async (wanted: string[], keepError = false): Promise<void> => {
    if (!isShown()) return
    const { running, refetch } = writesOfStore()
    const toFetch: string[] = []
    for (const k of wanted)
      if (running.has(k)) refetch.add(k)
      else toFetch.push(k)
    if (toFetch.length === 0) return
    const mine = new Map(toFetch.map(k => [k, bump(k)]))

    try {
      const pairs = await store.multiGet(toFetch)
      if (!isShown()) return
      const tracked = new Set(keysRef.current)
      const parsed: [string, T | null][] = []
      let parseError: unknown = null
      for (const [k, raw] of pairs) {
        // A write or a newer fetch already claimed this key - this answer
        // is no longer the current one.
        if (keyTicket.current.get(k) !== mine.get(k)) continue
        // Left the tracked list while this fetch was in flight. Storing it
        // would also mark it "already fetched", so if it rejoined later it
        // would show this answer instead of being fetched again.
        if (!tracked.has(k)) continue
        // Parsed here, not in the state updater: that runs while rendering, and
        // one malformed value from another device would crash the screen.
        try {
          parsed.push([k, raw == null ? null : parseRef.current(raw)])
        }
        catch (e) {
          parseError = e
        }
      }
      if (parsed.length > 0)
        setValues((prev) => {
          const next = { ...prev }
          for (const [k, value] of parsed) setOwn(next, k, value)
          return next
        })
      if (parseError != null) setError(normalizeError(parseError))
      else if (!keepError) setError(null)
    }
    catch (e) {
      if (!isShown()) return
      // Only surface the failure if at least one of these keys is still
      // uncontested - a fetch overtaken by a write or another fetch failing
      // is not new information.
      const stillCurrent = toFetch.some(k => keyTicket.current.get(k) === mine.get(k))
      if (stillCurrent) setError(normalizeError(e))
    }
  }, [store, setValues, isShown, writesOfStore])

  // Fetches keys new to the tracked list and drops values for keys no longer
  // in it. Doubles as the initial load: on mount every key is "missing".
  useEffect(() => {
    const current = keysRef.current
    // Own properties only: `in` also sees Object.prototype, so a key named
    // `constructor` or `toString` was treated as already fetched and never
    // loaded.
    const missing = current.filter(k => !hasOwn(valuesRef.current, k))

    const keep = new Set(current)
    setValues((prev) => {
      let changed = false
      const next: Record<string, T | null> = {}
      for (const k of Object.keys(prev))
        if (keep.has(k)) setOwn(next, k, prev[k])
        else changed = true

      return changed ? next : prev
    })

    if (!hasLoadedOnce.current) {
      // The list can change before the first load is over, and that fetches
      // everything still missing again. Only the last of them ends the load.
      const mine = ++loadTicket.current
      setLoading(true)
      void fetchKeys(missing).finally(() => {
        if (!isShown() || loadTicket.current !== mine) return
        hasLoadedOnce.current = true
        setLoading(false)
      })
    }
    else if (missing.length > 0) {
      void fetchKeys(missing)
    }
  }, [keysSignature, fetchKeys, setValues, isShown])

  useEffect(() => {
    if (!watch) return
    return store.onRemoteChange((e) => {
      if (e.keys.length === 0) {
        void fetchKeys(keysRef.current)
        return
      }
      const tracked = new Set(keysRef.current)
      const intersecting = e.keys.filter(k => tracked.has(k))
      if (intersecting.length > 0) void fetchKeys(intersecting)
    })
  }, [store, watch, fetchKeys])

  /** Shows the new value at once, then writes it. */
  const write = useCallback(async (
    key: string,
    next: T | null,
    send: () => Promise<void>
  ): Promise<void> => {
    if (isShown()) {
      bump(key)
      setValues(prev => ({ ...prev, [key]: next }))
    }
    const { running, refetch } = writesOfStore()
    running.set(key, (running.get(key) ?? 0) + 1)
    let failed = false
    try {
      await send()
      if (isShown()) setError(null)
    }
    catch (e) {
      if (isShown()) setError(normalizeError(e))
      failed = true
      // A refused removal is not queued either: the value is still there.
      if (next === null) refetch.add(key)
      throw e
    }
    finally {
      const left = running.get(key)! - 1
      if (left > 0) running.set(key, left)
      else running.delete(key)
      if (left === 0 && refetch.delete(key) && keysRef.current.includes(key)) void fetchKeys([key], failed)
    }
  }, [setValues, fetchKeys, isShown, writesOfStore])

  const setValue = useCallback(
    (key: string, next: T): Promise<void> =>
      write(key, next, async () => await store.setItem(key, serializeRef.current(next))),
    [store, write]
  )

  const remove = useCallback(
    (key: string): Promise<void> => write(key, null, async () => await store.removeItem(key)),
    [store, write]
  )

  const refresh = useCallback(async (): Promise<void> => {
    setLoading(true)
    try {
      await fetchKeys(keysRef.current)
    }
    finally {
      if (isShown()) setLoading(false)
    }
  }, [fetchKeys, isShown])

  return { values, loading, error, setValue, remove, refresh }
}

const NO_KEYS: string[] = []

export interface UseCloudCollectionResult<T> extends UseCloudItemsResult<T> {
  /** Keys currently in the collection. */
  keys: string[]
}

/**
 * Live-binds every key starting with `prefix` to component state.
 *
 * Adds the membership index `useCloudItems` needs but does not derive
 * itself: `getAllKeys()` filtered by prefix on mount and after any remote
 * change that could plausibly have added or removed a member, then
 * `useCloudItems` for the values.
 *
 * A `setValue` for a key not seen before joins the collection immediately -
 * a newly created record should appear in its own list without waiting on a
 * round trip to confirm it.
 *
 * ```tsx
 * const { keys, values, setValue, remove } = useCloudCollection<Note>(store, 'note:')
 * ```
 */
export function useCloudCollection<T = unknown>(
  store: CloudStore,
  prefix: string,
  options: UseCloudItemsOptions<T> = {}
): UseCloudCollectionResult<T> {
  const { watch = true } = options

  // The store and prefix are part of the state, so keys listed for the previous
  // ones are never shown - or fetched - under the new ones while a listing runs.
  const [membership, setMembership] = useState<{ store: CloudStore; prefix: string; keys: string[] }>(
    { store, prefix, keys: [] }
  )
  const keys = membership.store === store && membership.prefix === prefix ? membership.keys : NO_KEYS

  const shown = useRef({ store, prefix })
  shown.current = { store, prefix }

  /** Ignored for a prefix no longer shown: a write can outlive the one it was made under. */
  const setKeys = useCallback((update: (prev: string[]) => string[]): void => {
    if (shown.current.store !== store || shown.current.prefix !== prefix) return
    setMembership((prev) => {
      const same = prev.store === store && prev.prefix === prefix
      const before = same ? prev.keys : NO_KEYS
      const after = update(before)
      return same && after === before ? prev : { store, prefix, keys: after }
    })
  }, [store, prefix])
  /** What the last answered listing was for, whether it succeeded or not. */
  const [listedFor, setListedFor] = useState<{ store: CloudStore; prefix: string } | null>(null)
  const [listError, setListError] = useState<CloudSyncError | null>(null)

  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const isShown = useCallback(
    (): boolean => mounted.current && shown.current.store === store && shown.current.prefix === prefix,
    [store, prefix]
  )

  /**
   * Local membership changes, in order. A listing that did not start after the
   * write had settled may or may not have seen it, so the change is applied on
   * top: otherwise a key created by `setValue` would vanish from the list when
   * the listing landed, and a removed one would reappear.
   */
  const localOps = useRef<{ key: string; op: 'add' | 'remove'; settledAt: number | null }[]>([])
  const clock = useRef(0)
  const listTicket = useRef(0)

  const recordOp = (key: string, op: 'add' | 'remove'): (() => void) => {
    const entry = { key, op, settledAt: null as number | null }
    localOps.current.push(entry)
    return () => {
      clock.current += 1
      entry.settledAt = clock.current
    }
  }

  const listKeys = useCallback(async (): Promise<void> => {
    if (!isShown()) return
    const mine = ++listTicket.current
    const startedAt = clock.current
    let all: string[]
    try {
      all = await store.getAllKeys()
    }
    catch (e) {
      if (!isShown() || listTicket.current !== mine) return
      setListError(normalizeError(e))
      setListedFor({ store, prefix })
      return
    }
    // A newer listing started after this one; its answer is the fresher one.
    if (!isShown() || listTicket.current !== mine) return

    // What had settled before this listing started is reflected in what it saw.
    localOps.current = localOps.current.filter(o => o.settledAt == null || o.settledAt > startedAt)
    const listed = new Set(all.filter(k => k.startsWith(prefix)))
    for (const { key, op } of localOps.current)
      if (op === 'remove') listed.delete(key)
      else if (key.startsWith(prefix)) listed.add(key)
    setKeys(() => [...listed])
    setListError(null)
    setListedFor({ store, prefix })
  }, [store, prefix, setKeys, isShown])

  // The changes were made in the previous store, so they say nothing about this one.
  useEffect(() => {
    localOps.current = []
  }, [store])

  useEffect(() => {
    void listKeys()
  }, [listKeys])

  useEffect(() => {
    if (!watch) return
    return store.onRemoteChange((e) => {
      // A prefix collection can gain or lose members on another device, not
      // just change the value of one already in it - re-list on an opaque
      // event too, not only one that names a key under this prefix.
      if (e.keys.length > 0 && !e.keys.some(k => k.startsWith(prefix))) return
      void listKeys()
    })
  }, [store, prefix, watch, listKeys])

  const items = useCloudItems<T>(store, keys, options)

  const { setValue: writeValue, remove: removeValue, refresh: refreshValues } = items

  const setValue = useCallback(async (key: string, next: T): Promise<void> => {
    const settled = recordOp(key, 'add')
    if (key.startsWith(prefix)) setKeys(prev => (prev.includes(key) ? prev : [...prev, key]))
    try {
      await writeValue(key, next)
    }
    finally {
      settled()
    }
  }, [writeValue, prefix, setKeys])

  const remove = useCallback(async (key: string): Promise<void> => {
    const settled = recordOp(key, 'remove')
    setKeys(prev => (prev.includes(key) ? prev.filter(k => k !== key) : prev))
    try {
      await removeValue(key)
      settled()
    }
    catch (e) {
      // Still there, so it goes back into the list.
      settled()
      void listKeys()
      throw e
    }
  }, [removeValue, setKeys, listKeys])

  const refresh = useCallback(async (): Promise<void> => {
    // Concurrent, not sequential: a key that only `listKeys` turns up gets
    // its value shortly after anyway, through the same membership-diff
    // effect that handles a live remote event, so there is nothing to gain
    // from waiting for the listing before starting `refreshValues()`.
    await Promise.all([listKeys(), refreshValues()])
  }, [listKeys, refreshValues])

  const error = items.error ?? listError

  // The values load in a second step, once the listing has named them. Until
  // that is done too, an empty list means "not known yet", not "nothing there".
  const settled = listedFor?.store === store && listedFor.prefix === prefix
    && (error != null || keys.every(k => hasOwn(items.values, k)))
  const settledFor = useRef<typeof listedFor>(null)
  if (settled) settledFor.current = listedFor
  const loading = items.loading || settledFor.current?.store !== store || settledFor.current.prefix !== prefix

  return { ...items, loading, error, setValue, remove, refresh, keys }
}

export interface UseAccountStatusResult {
  status: AccountStatus | null
  /**
   * True once a *different* identity has signed in since this hook mounted.
   *
   * The signal to drop user-scoped caches. Latched rather than momentary, so a
   * screen that mounts just after the event still sees it.
   */
  identityChanged: boolean
  error: CloudSyncError | null
  refresh: () => Promise<void>
}

/**
 * Tracks a provider's account state, including the identity-switch event.
 *
 * ```tsx
 * const { status, identityChanged } = useAccountStatus(icloudKV)
 * if (status === 'noAccount') return <SignInPrompt />
 * ```
 */
export function useAccountStatus(provider: CloudProvider): UseAccountStatusResult {
  const [status, setStatus] = useState<AccountStatus | null>(null)
  const [identityChanged, setIdentityChanged] = useState(false)
  const [error, setError] = useState<CloudSyncError | null>(null)

  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  // Bumped by every refresh and every account event, so a status query that
  // was in flight when an event arrived cannot overwrite the newer status.
  const ticket = useRef(0)

  const refresh = useCallback(async (): Promise<void> => {
    const mine = ++ticket.current
    try {
      const next = await provider.getAccountStatus()
      if (!mounted.current || ticket.current !== mine) return
      setStatus(next)
      setError(null)
    }
    catch (e) {
      if (mounted.current && ticket.current === mine) setError(normalizeError(e))
    }
  }, [provider])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    if (provider.onAccountChange == null) return
    return provider.onAccountChange((e: AccountChangeEvent) => {
      ticket.current += 1
      setStatus(e.status)
      if (e.identityChanged) setIdentityChanged(true)
    })
  }, [provider])

  return { status, identityChanged, error, refresh }
}

function sameEntries(a: OutboxEntry[], b: OutboxEntry[]): boolean {
  return a.length === b.length && a.every((x, i) => {
    const y = b[i]
    return x.key === y.key && x.provider === y.provider && x.value === y.value
      && x.attempts === y.attempts && x.nextAttemptAt === y.nextAttemptAt
      && x.enqueuedAt === y.enqueuedAt && x.lastErrorCode === y.lastErrorCode
  })
}

export interface UsePendingWritesResult {
  pending: OutboxEntry[]
  /** Runs a flush now and refreshes the list. */
  flush: () => Promise<void>
  /** Abandons queued writes, then refreshes the list. */
  discard: (filter?: (e: OutboxEntry) => boolean) => void
}

/**
 * Drives a "pending sync" indicator.
 *
 * `pendingWrites()` is a synchronous read of a small JSON blob, so polling it
 * is cheap - and there is no event to subscribe to, because entries are added
 * from whichever call site failed rather than from one place that could emit.
 */
export function usePendingWrites(
  store: CloudStore,
  pollIntervalMs = 2000
): UsePendingWritesResult {
  const [pending, setPending] = useState<OutboxEntry[]>(() => store.pendingWrites())

  const sync = useCallback(() => {
    const next = store.pendingWrites()
    // Same list, same state: a new array every tick re-rendered the screen for
    // as long as it was open.
    setPending(prev => (sameEntries(prev, next) ? prev : next))
  }, [store])

  useEffect(() => {
    sync()
    if (pollIntervalMs <= 0) return
    const timer = setInterval(sync, pollIntervalMs)
    return () => clearInterval(timer)
  }, [sync, pollIntervalMs])

  const flush = useCallback(async (): Promise<void> => {
    try {
      await store.flushOutbox()
    }
    finally {
      // Refresh either way: a flush that partially failed still changed the
      // queue, and the indicator should show what is actually left.
      sync()
    }
  }, [store, sync])

  const discard = useCallback((filter?: (e: OutboxEntry) => boolean): void => {
    store.discardPendingWrites(filter)
    sync()
  }, [store, sync])

  return { pending, flush, discard }
}

/**
 * Subscribes to remote-change events for the life of the component.
 *
 * The listener is held in a ref, so passing an inline arrow function does not
 * tear down and rebuild the subscription on every render.
 */
export function useRemoteChange(
  store: CloudStore,
  listener: (e: RemoteChangeEvent) => void
): void {
  const ref = useRef(listener)
  ref.current = listener

  useEffect(() => store.onRemoteChange(e => ref.current(e)), [store])
}

/**
 * Per-provider storage usage, refreshed on demand.
 *
 * Not polled: `getQuota` is a network round trip per provider, and a number
 * that moves this slowly does not need watching.
 */
export function useQuota(store: CloudStore): {
  quota: Awaited<ReturnType<CloudStore['getQuota']>>
  loading: boolean
  refresh: () => Promise<void>
} {
  type Quota = Awaited<ReturnType<CloudStore['getQuota']>>
  const [quota, setQuota] = useState<Quota>([])
  const [loading, setLoading] = useState(false)

  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const refresh = useCallback(async (): Promise<void> => {
    setLoading(true)
    try {
      const next = await store.getQuota()
      if (mounted.current) setQuota(next)
    }
    finally {
      if (mounted.current) setLoading(false)
    }
  }, [store])

  return useMemo(() => ({ quota, loading, refresh }), [quota, loading, refresh])
}
