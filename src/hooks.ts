import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'

import type { CloudStore } from './store'
import { isOvertaken, normalizeError, type CloudSyncError } from './errors'
import { READ_ROUNDS } from './internal/batches'
import { hasOwn, setOwn } from './internal/records'
import { createShown, type Shown } from './internal/shown'
import { assertPresent, onNextUser, presentUser, type StoreUser } from './internal/storeUsers'
import type {
  AccountChangeEvent,
  AccountStatus,
  CloudProvider,
  OutboxEntry,
  QuotaInfo,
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
 * here once. So is what no app thought of: another user signing in.
 */

/**
 * Who the data on screen belongs to. Another one once another user signs in, or
 * the component is given another store, and either way the hooks start over:
 * what was read for one user is not shown to the next. Always on, whatever
 * `watch` says.
 */
function useUser(store: CloudStore): StoreUser {
  const follow = useCallback((onChange: () => void) => onNextUser(store, onChange), [store])
  const present = (): StoreUser => presentUser(store)
  return useSyncExternalStore(follow, present, present)
}

/**
 * What the component shows, which starts anew whenever a part of `owner` is
 * another one. Returns the state to render, and where to change it: also for a
 * function of an earlier render, when the component has been to another key and
 * is back.
 */
function useShown<S extends object>(first: () => S, owner: unknown[]): [S, () => Shown<S>] {
  const shown = useMemo(() => createShown(first()), owner)
  const latest = useRef({ owner, shown })
  latest.current = { owner, shown }
  const own = useCallback(() => {
    const { owner: present, shown: theirs } = latest.current
    return present.every((part, i) => part === owner[i]) ? theirs : shown
  }, owner)
  return [useSyncExternalStore(shown.follow, shown.get, shown.get), own]
}

/** The format of the app as the last render has it. An inline function does not start the effects again. */
function useFormat<T>({ parse, serialize }: Pick<UseCloudItemsOptions<T>, 'parse' | 'serialize'>) {
  const format = {
    parse: parse ?? JSON.parse as (raw: string) => T,
    serialize: serialize ?? JSON.stringify as (value: T) => string,
  }
  const latest = useRef(format)
  latest.current = format
  return latest
}

/**
 * Asks once more when somebody has signed in while the answer was on its way.
 * If it is another user the hook starts over, once the store has found that out.
 * But it can be the same one, with a new token, and then nobody asks again.
 */
async function askAgain<T>(isShown: () => boolean, ask: () => Promise<T>): Promise<T> {
  try {
    return await ask()
  }
  catch (e) {
    if (!isShown() || !isOvertaken(normalizeError(e))) throw e
    return await ask()
  }
}

/** Reads again when the user who was there all along can be read again, for example after signing back in. */
function useReturn(store: CloudStore, watch: boolean, read: () => Promise<void>): void {
  useEffect(() => {
    if (!watch) return
    return store.onAccountChange((e) => {
      if (e.status === 'available' && !e.identityChanged) void read()
    })
  }, [store, watch, read])
}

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
  /** Returned until the first read is there. A key that does not exist is null then. Default null. */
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
   *
   * Also re-reads when the user is reported as signed in again. That another
   * user has signed in is not for this option to ignore: their data is loaded,
   * and what was shown before goes, in any case.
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
  const { initialValue = null, watch = true } = options
  const format = useFormat(options)

  const user = useUser(store)
  const [{ value, loading, error }, own] = useShown<Pick<UseCloudItemResult<T>, 'value' | 'loading' | 'error'>>(
    () => ({ value: initialValue, loading: true, error: null }),
    [user, key]
  )
  const isShown = useCallback((): boolean => !user.isGone() && own().isFollowed(), [user, own])

  /**
   * Writes made through this hook that have not settled yet. Kept per user and
   * key, since the hook can move on to another store or key and back while one
   * runs. The next user does not wait for those of the one before.
   */
  const writes = useRef(new WeakMap<StoreUser, Map<string, Set<Promise<void>>>>())
  const runningWrites = useCallback((): Set<Promise<void>> => {
    let ofUser = writes.current.get(user)
    if (ofUser == null) {
      ofUser = new Map<string, Set<Promise<void>>>()
      writes.current.set(user, ofUser)
    }
    let ofKey = ofUser.get(key)
    if (ofKey == null) ofUser.set(key, ofKey = new Set())
    return ofKey
  }, [user, key])

  const read = useCallback(async (quiet = false, keepError = false): Promise<void> => {
    // The next user would answer.
    if (user.isGone()) return
    const item = own()
    // A refresh or a write can overtake this. Its answer is dropped then.
    const isCurrent = item.begin()
    if (!quiet) item.set({ loading: true })
    try {
      const raw = await askAgain(isShown, () => store.getItem(key))
      if (!isCurrent()) return
      item.set({ value: raw == null ? null : format.current.parse(raw) })
      if (!keepError) item.set({ error: null })
    }
    catch (e) {
      // The value is deliberately left as-is rather than cleared: a failed read
      // is not evidence the key is gone, and blanking the screen on a network
      // blip is worse than showing what was last known alongside the error.
      if (isCurrent()) item.set({ error: normalizeError(e) })
    }
    finally {
      if (isCurrent()) item.set({ loading: false })
    }
  }, [store, key, user, own, isShown, format])

  /**
   * Reads again once this hook's own writes have settled. A read that runs
   * alongside one returns the value from before it, and would put that back on
   * screen for good: nothing reads again when the write lands.
   */
  const reread = useCallback(async (quiet: boolean, keepError = false): Promise<void> => {
    const running = runningWrites()
    while (running.size > 0) {
      await Promise.all([...running].map(p => p.catch(() => undefined)))
      if (!isShown()) return
    }
    await read(quiet, keepError)
  }, [read, isShown, runningWrites])

  const refresh = useCallback((): Promise<void> => reread(false), [reread])

  // On mount, and when a hidden screen (React's `Activity`) is shown again. That
  // one still has its value, and `loading` is true from the start for a new one.
  useEffect(() => {
    void reread(true)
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

  useReturn(store, watch, useCallback(() => reread(true), [reread]))

  /** Shows the new value at once, then writes it. */
  const write = useCallback(async (next: T | null, send: () => Promise<void>): Promise<void> => {
    assertPresent(user)
    const item = own()
    // Optimistic: the store queues retryable failures, so the write usually
    // lands eventually even when this call rejects. Reverting on error would
    // discard a value the outbox is still going to deliver.
    item.set({ value: next, loading: false })
    // The answer to a read in flight is older, and must not land on top.
    item.begin()
    const running = runningWrites()
    const sent = user.write(send)
    running.add(sent)
    try {
      await sent
      item.set({ error: null })
    }
    catch (e) {
      running.delete(sent)
      item.set({ error: normalizeError(e) })
      // A refused removal is not queued either: the value is still there.
      if (next === null && isShown()) void reread(true, true)
      throw e
    }
    finally {
      running.delete(sent)
    }
  }, [user, own, isShown, runningWrites, reread])

  const setValue = useCallback(
    (next: T): Promise<void> => write(next, async () => await store.setItem(key, format.current.serialize(next))),
    [store, key, write, format]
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
   * tracked key, same as `useCloudItem`. So does another user signing in, with
   * this option off as well.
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
  const { watch = true } = options
  const format = useFormat(options)

  const user = useUser(store)
  const [{ values, loading, error }, own] = useShown<ItemsState<T>>(
    () => ({ values: {}, loading: true, error: null, hasLoaded: false }),
    [user]
  )
  const isShown = useCallback((): boolean => !user.isGone() && own().isFollowed(), [user, own])

  /**
   * Keys with a write of ours still running, and those of them somebody asked to
   * fetch meanwhile. Such a fetch would return the value from before the write
   * and put it back on screen, so it waits for the write. The next user does not
   * wait for those of the one before.
   */
  const writes = useRef(new WeakMap<StoreUser, { running: Map<string, number>; refetch: Set<string> }>())
  const writesOfUser = useCallback((): { running: Map<string, number>; refetch: Set<string> } => {
    let ofUser = writes.current.get(user)
    if (ofUser == null) writes.current.set(user, ofUser = { running: new Map(), refetch: new Set() })
    return ofUser
  }, [user])

  const keysRef = useRef(keys)
  keysRef.current = keys
  const keysSignature = JSON.stringify(keys)

  const fetchKeys = useCallback(async (wanted: string[], keepError = false): Promise<void> => {
    // The next user would answer.
    if (user.isGone()) return
    const items = own()
    // With nothing to show, there is nothing left that an error could be about.
    if (wanted.length === 0 && !keepError) items.set({ error: null })
    const { running, refetch } = writesOfUser()
    const toFetch: string[] = []
    for (const k of wanted)
      if (running.has(k)) refetch.add(k)
      else toFetch.push(k)
    if (toFetch.length === 0) return
    // By key, not one for all: two fetches of different keys run at the same
    // time (an initial load still in flight plus a remote event for a key that
    // just appeared), and neither makes the other's answer out of date.
    const isCurrent = new Map(toFetch.map(k => [k, items.begin(k)]))

    try {
      const { pairs, failure } = await askAgain(isShown, () => readWhatCanBe(store, toFetch))
      const tracked = new Set(keysRef.current)
      const next = { ...items.get().values }
      let failed: unknown = failure
      for (const [k, raw] of pairs) {
        // A write or a newer fetch already claimed this key - this answer
        // is no longer the current one.
        if (isCurrent.get(k)?.() !== true) continue
        // Left the tracked list while this fetch was in flight. Storing it
        // would also mark it "already fetched", so if it rejoined later it
        // would show this answer instead of being fetched again.
        if (!tracked.has(k)) continue
        // One malformed value from another device does not keep the others from
        // the screen.
        try {
          setOwn(next, k, raw == null ? null : format.current.parse(raw))
        }
        catch (e) {
          failed ??= e
        }
      }
      items.set({ values: next })
      if (failed != null) items.set({ error: normalizeError(failed) })
      else if (!keepError) items.set({ error: null })
    }
    catch (e) {
      // Only surface the failure if at least one of these keys is still
      // uncontested - a fetch overtaken by a write or another fetch failing
      // is not new information.
      if ([...isCurrent.values()].some(isLatest => isLatest())) items.set({ error: normalizeError(e) })
    }
  }, [store, user, own, isShown, writesOfUser, format])

  /** {@link fetchKeys} with `loading` set. Of several at a time, the last one ends it. */
  const load = useCallback(async (wanted: string[], keepError = false): Promise<void> => {
    if (user.isGone()) return
    const items = own()
    const isCurrent = items.begin()
    items.set({ loading: true })
    await fetchKeys(wanted, keepError)
    if (isCurrent()) items.set({ loading: false, hasLoaded: true })
  }, [user, own, fetchKeys])

  // While the screen is hidden (React's `Activity`), nobody hears of changes.
  const wasHidden = useRef(false)
  useEffect(() => () => {
    wasHidden.current = true
  }, [])

  // Fetches keys new to the tracked list and drops values for keys no longer
  // in it. Doubles as the initial load: on mount every key is "missing".
  useEffect(() => {
    const items = own()
    const { values, hasLoaded } = items.get()
    const current = keysRef.current
    // Own properties only: `in` also sees Object.prototype, so a key named
    // `constructor` or `toString` was treated as already fetched and never
    // loaded.
    const missing = current.filter(k => wasHidden.current || !hasOwn(values, k))
    wasHidden.current = false
    // To show a value again that could not be removed is not the success that clears the error.
    const { refetch } = writesOfUser()
    const keepError = missing.filter(k => refetch.delete(k)).length > 0

    const keep = new Set(current)
    const kept = Object.entries(values).filter(([k]) => keep.has(k))
    if (kept.length < Object.keys(values).length) items.set({ values: Object.fromEntries(kept) })

    // The list can change before the first load is over, and that fetches
    // everything still missing again.
    if (!hasLoaded) void load(missing, keepError)
    else if (missing.length > 0 || current.length === 0) void fetchKeys(missing, keepError)
  }, [keysSignature, own, load, fetchKeys, writesOfUser])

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

  useReturn(store, watch, useCallback(() => fetchKeys(keysRef.current), [fetchKeys]))

  /** Shows the new value at once, then writes it. */
  const write = useCallback(async (
    key: string,
    next: T | null,
    send: () => Promise<void>
  ): Promise<void> => {
    assertPresent(user)
    const items = own()
    items.begin(key)
    const values = { ...items.get().values }
    // A removed key that is not in the list is fetched when it gets there: the
    // removal may be refused, or another device have written it since.
    if (next !== null || keysRef.current.includes(key)) setOwn(values, key, next)
    else if (hasOwn(values, key)) delete values[key]
    items.set({ values })
    const { running, refetch } = writesOfUser()
    running.set(key, (running.get(key) ?? 0) + 1)
    let failed = false
    try {
      await user.write(send)
      items.set({ error: null })
    }
    catch (e) {
      items.set({ error: normalizeError(e) })
      failed = true
      // A refused removal is not queued either: the value is still there.
      if (next === null) refetch.add(key)
      throw e
    }
    finally {
      const left = running.get(key)! - 1
      if (left > 0) running.set(key, left)
      else running.delete(key)
      // One that is not in the list is fetched when it is back there, as after a refused removal.
      if (left === 0 && isShown() && keysRef.current.includes(key) && refetch.delete(key)) void fetchKeys([key], failed)
    }
  }, [user, own, isShown, fetchKeys, writesOfUser])

  const setValue = useCallback(
    (key: string, next: T): Promise<void> =>
      write(key, next, async () => await store.setItem(key, format.current.serialize(next))),
    [store, write, format]
  )

  const remove = useCallback(
    (key: string): Promise<void> => write(key, null, async () => await store.removeItem(key)),
    [store, write]
  )

  const refresh = useCallback((): Promise<void> => load(keysRef.current), [load])

  return { values, loading, error, setValue, remove, refresh }
}

/** {@link UseCloudItemsResult}, and whether it is past the initial fetch. */
interface ItemsState<T> extends Pick<UseCloudItemsResult<T>, 'values' | 'loading' | 'error'> {
  hasLoaded: boolean
}

/**
 * `multiGet`, but a key that cannot be read does not keep the others from the
 * screen: the store says which one it is, and is asked again for the rest.
 */
async function readWhatCanBe(
  store: CloudStore,
  keys: string[],
  rounds = READ_ROUNDS
): Promise<{ pairs: [string, string | null][]; failure?: CloudSyncError }> {
  try {
    return { pairs: await store.multiGet(keys) }
  }
  catch (e) {
    const failure = normalizeError(e)
    const unreadable = new Set(failure.failures?.map(f => f.key))
    const rest = keys.filter(k => !unreadable.has(k))
    if (rounds === 1 || rest.length === 0 || rest.length === keys.length || isOvertaken(failure)) throw failure
    return { ...await readWhatCanBe(store, rest, rounds - 1), failure }
  }
}

/** What the last listing has said, and whether there was one at all. */
interface ListState {
  keys: string[]
  isListed: boolean
  error: CloudSyncError | null
}

/** A key that this device has added or removed. */
interface LocalOp {
  key: string
  op: 'add' | 'remove'
  settledAt: number | null
}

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

  const user = useUser(store)
  // By prefix as well, so keys listed for the previous one are never shown - or
  // fetched - under the new one while a listing runs.
  const [{ keys, isListed, error: listError }, own] = useShown<ListState>(
    () => ({ keys: [], isListed: false, error: null }),
    [user, prefix]
  )
  const isShown = useCallback((): boolean => !user.isGone() && own().isFollowed(), [user, own])

  /**
   * Local membership changes, in order. A listing that did not start after the
   * write had settled may or may not have seen it, so the change is applied on
   * top: otherwise a key created by `setValue` would vanish from the list when
   * the listing landed, and a removed one would reappear. Those made by one user
   * say nothing about what the next one has.
   */
  const localOps = useRef(new WeakMap<StoreUser, LocalOp[]>())
  const clock = useRef(0)

  const recordOp = useCallback((key: string, op: LocalOp['op']): (() => void) => {
    const entry: LocalOp = { key, op, settledAt: null }
    localOps.current.set(user, [...localOps.current.get(user) ?? [], entry])
    return () => {
      clock.current += 1
      entry.settledAt = clock.current
    }
  }, [user])

  const listKeys = useCallback(async (): Promise<void> => {
    // The next user would answer.
    if (user.isGone()) return
    const list = own()
    // Of two listings the one that started last is the fresher one.
    const isCurrent = list.begin()
    const startedAt = clock.current
    let all: string[]
    try {
      all = await askAgain(isShown, () => store.getAllKeys())
    }
    catch (e) {
      if (isCurrent()) list.set({ isListed: true, error: normalizeError(e) })
      return
    }
    if (!isCurrent()) return

    // What had settled before this listing started is reflected in what it saw.
    const ops = (localOps.current.get(user) ?? []).filter(o => o.settledAt == null || o.settledAt > startedAt)
    localOps.current.set(user, ops)
    const listed = new Set(all.filter(k => k.startsWith(prefix)))
    for (const { key, op } of ops)
      if (op === 'remove') listed.delete(key)
      else if (key.startsWith(prefix)) listed.add(key)
    list.set({ keys: [...listed], isListed: true, error: null })
  }, [store, user, prefix, own, isShown])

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

  useReturn(store, watch, listKeys)

  const items = useCloudItems<T>(store, keys, options)

  const { setValue: writeValue, remove: removeValue, refresh: refreshValues } = items

  const setValue = useCallback(async (key: string, next: T): Promise<void> => {
    assertPresent(user)
    const settled = recordOp(key, 'add')
    const list = own()
    const { keys } = list.get()
    if (key.startsWith(prefix) && !keys.includes(key)) list.set({ keys: [...keys, key] })
    try {
      await writeValue(key, next)
    }
    finally {
      settled()
    }
  }, [user, recordOp, writeValue, prefix, own])

  const remove = useCallback(async (key: string): Promise<void> => {
    assertPresent(user)
    const settled = recordOp(key, 'remove')
    const list = own()
    const { keys } = list.get()
    if (keys.includes(key)) list.set({ keys: keys.filter(k => k !== key) })
    try {
      await removeValue(key)
      settled()
    }
    catch (e) {
      // Still there, so it goes back into the list.
      settled()
      if (isShown()) void listKeys()
      throw e
    }
  }, [user, recordOp, removeValue, own, isShown, listKeys])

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
  const isComplete = isListed && (error != null || keys.every(k => hasOwn(items.values, k)))
  const completed = useRef<typeof own | null>(null)
  if (isComplete) completed.current = own
  const loading = items.loading || completed.current !== own

  return { ...items, loading, error, setValue, remove, refresh, keys }
}

export interface UseAccountStatusResult {
  status: AccountStatus | null
  /**
   * True once a *different* identity has signed in since this hook was given
   * the provider, for as long as the component is mounted.
   *
   * A component that is mounted later does not see it. To drop user-scoped
   * caches, use the hook where it is always mounted, or
   * `store.onAccountChange`.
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
  const [state, own] = useShown<Omit<UseAccountStatusResult, 'refresh'>>(
    () => ({ status: null, identityChanged: false, error: null }),
    [provider]
  )

  const refresh = useCallback(async (): Promise<void> => {
    const account = own()
    const isCurrent = account.begin()
    try {
      const status = await provider.getAccountStatus()
      if (isCurrent()) account.set({ status, error: null })
    }
    catch (e) {
      if (isCurrent()) account.set({ error: normalizeError(e) })
    }
  }, [provider, own])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => provider.onAccountChange?.((e: AccountChangeEvent) => {
    const account = own()
    // A status query that is still in flight has the older answer.
    account.begin()
    account.set({ status: e.status, error: null })
    if (e.identityChanged) account.set({ identityChanged: true })
  }), [provider, own])

  return { ...state, refresh }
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
  const user = useUser(store)
  // Another store or user has a queue of its own, from the first render on.
  const [{ pending }, own] = useShown(() => ({ pending: store.pendingWrites() }), [user])

  const sync = useCallback(() => {
    const queue = own()
    const next = store.pendingWrites()
    // Same list, same state: a new array every tick re-rendered the screen for
    // as long as it was open.
    if (!sameEntries(queue.get().pending, next)) queue.set({ pending: next })
  }, [store, own])

  useEffect(() => {
    sync()
    if (pollIntervalMs <= 0) return
    const timer = setInterval(sync, pollIntervalMs)
    return () => clearInterval(timer)
  }, [sync, pollIntervalMs])

  // What names nobody is dropped when somebody signs out, and must not stay on screen.
  useEffect(() => store.onAccountChange(sync), [store, sync])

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
    // Somebody else's queue is not what was on screen.
    if (user.isGone()) return
    store.discardPendingWrites(filter)
    sync()
  }, [store, user, sync])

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
 * that moves this slowly does not need watching. Empty until the first
 * `refresh()`, and again once another user has signed in.
 */
export function useQuota(store: CloudStore): {
  quota: QuotaInfo[]
  loading: boolean
  refresh: () => Promise<void>
} {
  const user = useUser(store)
  const [{ quota, loading }, own] = useShown<{ quota: QuotaInfo[]; loading: boolean }>(
    () => ({ quota: [], loading: false }),
    [user]
  )

  const refresh = useCallback(async (): Promise<void> => {
    // Nobody waits for the numbers of a user who has left.
    if (user.isGone()) return
    const space = own()
    const isCurrent = space.begin()
    space.set({ loading: true })
    try {
      const quota = await store.getQuota()
      if (isCurrent()) space.set({ quota })
    }
    catch (e) {
      if (!user.isGone()) throw e
    }
    finally {
      if (isCurrent()) space.set({ loading: false })
    }
  }, [store, user, own])

  return useMemo(() => ({ quota, loading, refresh }), [quota, loading, refresh])
}
