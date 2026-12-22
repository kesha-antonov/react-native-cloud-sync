import { icloudKV } from './providers/icloudKV'
import { cloudKit } from './providers/cloudKit'
import { cloudKitEncrypted } from './providers/cloudKitEncrypted'
import { googleDrive } from './providers/googleDrive'
import { byteLength, fitsWithin } from './internal/bytes'
import { chunk, mapLimit, READ_CONCURRENCY, WRITE_CONCURRENCY } from './internal/concurrency'
import { assertKey, checkKey as findBrokenKeyRule } from './internal/keys'
import { withTimeout } from './internal/timeout'
import { attachAutoFlush } from './internal/autoFlush'
import { clampRetryAfterMs, setOwn } from './internal/records'
import { cancelled, CloudSyncError, ErrorCode, isRetryable, normalizeError } from './errors'
import {
  DEFAULT_TIERING,
  type AccountChangeEvent,
  type CloudProvider,
  type CloudStoreOptions,
  type DropReason,
  type DroppedWrite,
  type ItemWithMeta,
  type OutboxEntry,
  type ProviderName,
  type QuotaInfo,
  type RemoteChangeEvent,
  type ResolveCandidate,
  type ResolveFn,
  type TieringConfig,
  type Unsubscribe,
  type ValueCodec,
} from './types'

/**
 * A durable place to park failed writes.
 *
 * Defaults to memory, which is honest but loses the queue on app restart. Pass
 * an MMKV-backed adapter in production so an offline write survives being
 * killed - that is the whole point of the outbox.
 *
 * Both methods are synchronous: the outbox is read and rewritten on the write
 * path, where there is nowhere to await. AsyncStorage therefore cannot be
 * wrapped directly; keep a synchronous cache in front of it if that is the
 * only store you have.
 */
export interface OutboxStorage {
  getString: (key: string) => string | null | undefined
  set: (key: string, value: string) => void
}

const OUTBOX_KEY = 'rncs.outbox.v1'
/** The account each provider was last seen signed in to, for writes made while that cannot be asked. */
const ACCOUNTS_KEY = 'rncs.accounts.v1'

/**
 * Providers whose queued writes are never handed to `outboxStorage`.
 *
 * `cloudKitEncrypted` encrypts on device, inside the native layer, so the value
 * the store hands it is the app's plaintext. Persisting a failed write to the
 * durable outbox - typically an unencrypted MMKV or AsyncStorage file - would
 * leave exactly the data the app chose end-to-end encryption for sitting on
 * disk in the clear, for up to `outboxMaxAgeMs`. Those entries are queued in
 * memory instead: retried for as long as the process lives, lost on restart.
 */
const MEMORY_ONLY_OUTBOX_PROVIDERS: ReadonlySet<string> = new Set(['cloudKitEncrypted'])

/** Whether an entry stays out of `outboxStorage`. */
function isMemoryOnly(e: OutboxEntry): boolean {
  return e.sessionOnly === true || MEMORY_ONLY_OUTBOX_PROVIDERS.has(e.provider)
}

const DEFAULT_OUTBOX_MAX_ENTRIES = 1000
const DEFAULT_OUTBOX_MAX_ATTEMPTS = 12
const DEFAULT_OUTBOX_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const DEFAULT_AVAILABILITY_TTL_MS = 3_000

/** Queued writes sent per batch request while draining. */
const FLUSH_BATCH = 100

/** Keys copied per batch request by `migrate`. */
const MIGRATE_BATCH = 50

/** How long a queued write waits after an attempt that never reached the server. */
const OFFLINE_RETRY_MS = 5_000

/** What became of one key at one destination: stored, parked in the outbox, or refused. */
interface Outcome {
  status: 'done' | 'queued' | 'refused'
  error?: CloudSyncError
}

const DONE: Outcome = { status: 'done' }

/** One key's share of a write. A null value is a delete. */
interface WriteItem {
  key: string
  value: string | null
}

/** Who was signed in when a write was issued. */
interface WriteContext {
  epoch: number
  accountId?: string
}

const BUILT_IN: Record<string, CloudProvider> = {
  icloudKV,
  cloudKit,
  cloudKitEncrypted,
  googleDrive,
}

export interface MigrateOptions {
  from: ProviderName
  to: ProviderName
  /**
   * Keep going when a single key fails instead of aborting the whole
   * migration. Default true.
   *
   * A serial loop that throws on the first bad key leaves the user half
   * migrated with no record of how far it got, which is the worst of both
   * outcomes. The failures come back in the result instead.
   */
  continueOnError?: boolean
  /** Only migrate keys this returns true for. */
  filter?: (key: string) => boolean
  /** Called after each key, for a progress bar over a long migration. */
  onProgress?: (done: number, total: number) => void
}

export interface MigrateResult {
  copied: string[]
  /** Keys that held no value at the source and so had nothing to copy. */
  skipped: string[]
  /** Keys that could not be copied, with the reason for each. */
  failed: { key: string; error: CloudSyncError }[]
}

export interface FlushResult {
  drained: number
  remaining: number
  /** Entries abandoned during this flush. Also reported through `onDropped`. */
  dropped: DroppedWrite[]
}

export interface CloudStore {
  getItem: (key: string) => Promise<string | null>
  setItem: (key: string, value: string) => Promise<void>
  removeItem: (key: string) => Promise<void>
  getAllKeys: () => Promise<string[]>

  /** Reads many keys, batching per provider where the provider supports it. */
  multiGet: (keys: string[]) => Promise<[string, string | null][]>
  /** Writes many pairs, batching per destination. */
  multiSet: (entries: [string, string][]) => Promise<void>
  /** Removes many keys, batching per provider. */
  multiRemove: (keys: string[]) => Promise<void>
  /**
   * Removes every key this store can see. Enumerated, not hardcoded - a
   * "delete my data" flow that forgets a key has not deleted the user's data.
   */
  clear: () => Promise<{ removed: string[] }>

  /**
   * Every key and value the store can see, as one object.
   *
   * `getAllKeys()` followed by `multiGet()`, so it costs whatever those cost -
   * one batched request per provider that batches, a loop where one does not.
   * Here because it is the shape a debug screen or an export actually wants,
   * and because every key-value library being migrated from has it.
   */
  getAllItems: () => Promise<Record<string, string>>

  /** Per-provider storage usage, for the providers that report it. */
  getQuota: () => Promise<QuotaInfo[]>

  /** Copies every key from one provider to another. Does not delete the source. */
  migrate: (opts: MigrateOptions) => Promise<MigrateResult>

  /** Attempts to drain queued writes. Safe to call on reconnect or foreground. */
  flushOutbox: () => Promise<FlushResult>
  /** Entries still waiting, for surfacing a "pending sync" indicator. */
  pendingWrites: () => OutboxEntry[]
  /**
   * Abandons queued writes, optionally only those matching `filter`. Returns
   * how many were removed.
   *
   * The counterpart to `pendingWrites()`: a UI that can show a stuck write
   * should be able to let the user give up on it.
   */
  discardPendingWrites: (filter?: (e: OutboxEntry) => boolean) => number

  /** Registers an extra provider (e.g. the in-memory test double). */
  registerProvider: (provider: CloudProvider) => void

  /**
   * Remote-change events from every configured provider, merged.
   *
   * Previously only the raw providers exposed this, so the facade - the
   * recommended entry point - could not be subscribed to at all.
   */
  onRemoteChange: (listener: (e: RemoteChangeEvent) => void) => Unsubscribe
  /**
   * Account-change events from every configured provider, merged.
   *
   * The store also acts on these itself: an `identityChanged` event drops
   * provider caches and abandons queued writes, because both belong to the
   * account that just went away.
   */
  onAccountChange: (listener: (e: AccountChangeEvent) => void) => Unsubscribe

  /** Releases the store's own provider subscriptions. */
  dispose: () => void
}

export function createCloudStore(
  options: CloudStoreOptions & { outboxStorage?: OutboxStorage }
): CloudStore {
  const custom = new Map<string, CloudProvider>()
  const useOutbox = options.outbox ?? true
  const writeMode = options.writeMode ?? 'failover'
  const resolveValue = options.resolve
  // Repair defaults on with a resolver: without it the losing store keeps its
  // old value and every read has to resolve again, forever.
  const repairOnRead = options.repairOnRead ?? (resolveValue != null)
  const storage: OutboxStorage = options.outboxStorage ?? createMemoryOutboxStorage()
  const codec: ValueCodec | null = options.codec ?? null
  const validateKeys = options.validateKeys ?? true
  const timeoutMs = options.timeoutMs
  const availabilityTtlMs = options.availabilityTtlMs ?? DEFAULT_AVAILABILITY_TTL_MS
  const maxEntries = options.outboxMaxEntries ?? DEFAULT_OUTBOX_MAX_ENTRIES
  const maxAttempts = options.outboxMaxAttempts ?? DEFAULT_OUTBOX_MAX_ATTEMPTS
  const maxAgeMs = options.outboxMaxAgeMs ?? DEFAULT_OUTBOX_MAX_AGE_MS

  const tiering: TieringConfig | null
    = options.tiering === 'off'
      ? null
      : options.tiering === 'auto' || options.tiering == null
        ? DEFAULT_TIERING
        : options.tiering

  // ------------------------------------------------------------- providers

  function resolveProvider(name: ProviderName): CloudProvider {
    const found = custom.get(name) ?? BUILT_IN[name]
    if (found == null)
      throw new CloudSyncError(
        ErrorCode.CONTAINER_MISCONFIGURED,
        `[RNCloudSync] Unknown provider '${name}'. Register it with registerProvider() first.`
      )

    return found
  }

  /**
   * Memoised `isAvailable()`.
   *
   * The store asks before every operation, and for `icloudKV` that is a bridge
   * hop while for `googleDrive` it invokes the host's `getAccessToken`. A loop
   * over 100 keys used to cost 100+ probes on top of the work itself. Held
   * briefly, so a token expiring mid-session is still noticed quickly.
   */
  const availability = new Map<string, { at: number }>()
  /** Probes in flight, so a burst of operations shares one instead of each starting its own. */
  const probes = new Map<string, Promise<boolean>>()

  function isAvailable(p: CloudProvider): Promise<boolean> {
    if (availabilityTtlMs <= 0) return probe(p)

    const cached = availability.get(p.name)
    if (cached != null && Date.now() - cached.at < availabilityTtlMs) return Promise.resolve(true)

    const running = probes.get(p.name)
    if (running != null) return running

    const mine = probe(p).then((ok) => {
      // Dropped from the map means invalidated meanwhile: the answer is about
      // the account that has just left, so it must not be remembered.
      if (probes.get(p.name) === mine) {
        probes.delete(p.name)
        // Only a yes is remembered. After a no the user signs in, and the very
        // next operation has to notice.
        if (ok) availability.set(p.name, { at: Date.now() })
      }
      return ok
    })
    probes.set(p.name, mine)
    return mine
  }

  async function probe(p: CloudProvider): Promise<boolean> {
    try {
      const ok = await run(p, () => p.isAvailable())
      if (ok) seenAvailable.add(p.name)
      return ok
    }
    catch {
      // `isAvailable` is documented as non-throwing, but a timeout wrapper or a
      // third-party provider can still reject. Unavailable is the safe reading.
      return false
    }
  }

  function invalidateAvailability(name?: string): void {
    if (name == null) {
      availability.clear()
      probes.clear()
      return
    }
    availability.delete(name)
    probes.delete(name)
  }

  /** Applies the configured per-operation timeout, if any. */
  function run<T>(p: CloudProvider, op: () => Promise<T>): Promise<T> {
    if (timeoutMs == null) return op()
    return withTimeout(op(), timeoutMs, p.name)
  }

  /** Every configured provider that is currently usable, in preference order. */
  async function allAvailable(): Promise<CloudProvider[]> {
    const all = options.providers.map(resolveProvider)
    const usable = await Promise.all(all.map(isAvailable))
    return all.filter((_, i) => usable[i])
  }

  /** First configured+available provider, in the caller's preference order. */
  async function primary(): Promise<CloudProvider> {
    for (const name of options.providers) {
      const p = resolveProvider(name)
      if (await isAvailable(p)) return p
    }
    throw noneAvailable()
  }

  function noneAvailable(): CloudSyncError {
    return new CloudSyncError(
      ErrorCode.NOT_SIGNED_IN,
      `[RNCloudSync] None of the configured providers (${options.providers.join(', ')}) `
      + `is currently available.`
    )
  }

  function checkKey(key: string): void {
    if (validateKeys) assertKey(key, options.providers)
  }

  /**
   * Runs an app callback without letting it break the store. One throwing
   * listener used to stop the ones after it, and a throwing `onError` could
   * abandon a flush half way.
   */
  function notify(callback: () => void): void {
    try {
      callback()
    }
    catch (e) {
      console.error('[RNCloudSync] A callback passed to the store threw.', e)
    }
  }

  function reportError(e: CloudSyncError): void {
    if (options.onError != null) notify(() => options.onError!(e))
  }

  // ----------------------------------------------------------------- codec

  async function encode(key: string, value: string): Promise<string> {
    return codec == null ? value : await codec.encode(value, key)
  }

  async function decode(key: string, value: string): Promise<string> {
    return codec == null ? value : await codec.decode(value, key)
  }

  // ---------------------------------------------------------------- outbox

  /** Queued writes that must not reach durable storage - see {@link MEMORY_ONLY_OUTBOX_PROVIDERS}. */
  let volatileOutbox: OutboxEntry[] = []

  function readOutbox(): OutboxEntry[] {
    return [...readDurableOutbox(), ...volatileOutbox]
  }

  /** The last blob parsed. Every write looks at the queue, and it rarely changes. */
  let parsedOutbox: { raw: string; entries: OutboxEntry[] } | null = null

  function readDurableOutbox(): OutboxEntry[] {
    const raw = storage.getString(OUTBOX_KEY)
    if (raw == null) return []
    if (parsedOutbox?.raw === raw) return parsedOutbox.entries

    let entries: OutboxEntry[] = []
    try {
      const parsed: unknown = JSON.parse(raw)
      // Entry by entry: one malformed record in a shared storage file must not
      // throw on every later write path that reads the queue.
      if (Array.isArray(parsed))
        entries = parsed.filter(isOutboxEntry).filter(e => !isMemoryOnly(e))
    }
    catch {
      // Unreadable storage is an empty queue.
    }
    parsedOutbox = { raw, entries }
    return entries
  }

  function writeOutbox(entries: OutboxEntry[]): void {
    volatileOutbox = entries.filter(isMemoryOnly)
    storage.set(
      OUTBOX_KEY,
      JSON.stringify(entries.filter(e => !isMemoryOnly(e)))
    )
  }

  // An earlier version persisted these entries like any other. Move them into
  // memory and rewrite the durable copy without them, so plaintext a previous
  // run left on disk does not outlive this one.
  try {
    const raw = storage.getString(OUTBOX_KEY)
    const parsed: unknown = raw == null ? null : JSON.parse(raw)
    if (Array.isArray(parsed) && parsed.some(e => isOutboxEntry(e) && MEMORY_ONLY_OUTBOX_PROVIDERS.has(e.provider)))
      writeOutbox(parsed.filter(isOutboxEntry))
  }
  catch {
    // Unreadable storage is handled - as an empty queue - by readOutbox.
  }

  function reportDropped(entry: OutboxEntry, reason: DropReason, error?: CloudSyncError): void {
    if (options.onDropped != null) notify(() => options.onDropped!({ entry, reason, error }))
  }

  /** Queues writes for one provider, replacing whatever it had queued for those keys. */
  function enqueue(
    items: WriteItem[],
    provider: ProviderName,
    context: WriteContext,
    codeOf: (key: string) => string,
    sessionOnly = false
  ): void {
    if (!useOutbox || items.length === 0) return
    const replaced = new Set(items.map(i => i.key))
    const entries = readOutbox().filter(e => !(e.provider === provider && replaced.has(e.key)))
    const now = Date.now()
    // Offline the provider often cannot tell whose account it is. Unmarked, the
    // write would go to whoever is signed in by the time it is sent.
    const accountId = context.accountId ?? readAccounts()[provider]
    for (const { key, value } of items)
      entries.push({
        key,
        value,
        provider,
        attempts: 0,
        nextAttemptAt: now,
        enqueuedAt: now,
        lastErrorCode: codeOf(key),
        ...(accountId == null ? {} : { accountId }),
        ...(sessionOnly ? { sessionOnly } : {}),
      })

    // An unbounded queue is a slow leak: every enqueue rewrites the whole blob,
    // so a long offline stretch degrades the write path itself. Drop the oldest
    // and say so, rather than growing without limit or failing silently.
    const evicted = entries.splice(0, Math.max(0, entries.length - maxEntries))
    writeOutbox(entries)
    for (const entry of evicted) reportDropped(entry, 'queueFull')
  }

  /**
   * Queues removals for the providers that are signed out right now.
   *
   * Such a provider may still hold the key, and reads would bring it back once
   * it is signed in again. Only where it is known to have been in use, or the
   * queue would fill up with removals for a provider this device never has, and
   * only where they cannot reach another user's data: under the account last
   * seen, or, for a provider that cannot name one, until the app restarts (while
   * it runs, an account switch empties the queue).
   */
  function queueRemovals(
    present: CloudProvider[],
    epoch: number,
    keysFor: (provider: ProviderName) => string[]
  ): void {
    if (!useOutbox || epoch !== accountEpoch) return
    const accounts = readAccounts()
    for (const name of options.providers) {
      if (present.some(p => p.name === name)) continue
      const p = resolveProvider(name)
      const sessionOnly = p.getAccountId == null
      if (sessionOnly ? !seenAvailable.has(name) : accounts[name] == null) continue
      // Whatever is queued there already was brought up to date by `supersede`.
      const known = new Set(readOutbox().filter(e => e.provider === name).map(e => e.key))
      const items = keysFor(name)
        .filter(key => !known.has(key) && accepts(p, key))
        .map(key => ({ key, value: null }))
      enqueue(items, name, { epoch }, () => ErrorCode.NOT_SIGNED_IN, sessionOnly)
    }
  }

  /**
   * The keys whose removal this provider has yet to hear of.
   * Its copy counts as gone already.
   *
   * An entry from an earlier run only counts once the account is known to be the
   * one it was made for. Otherwise it would hide another user's data.
   */
  function pendingRemovals(provider: ProviderName): Set<string> {
    if (!useOutbox) return new Set()
    const account = seenAccounts.get(provider)
    const isOurs = (e: OutboxEntry): boolean =>
      e.accountId != null && account != null ? e.accountId === account : e.enqueuedAt >= createdAt
    return new Set(
      readOutbox().filter(e => e.provider === provider && e.value == null && isOurs(e)).map(e => e.key)
    )
  }

  /**
   * Forgets any queued write for these keys at this provider.
   *
   * Called after a *successful* direct write, and this is not an optimisation.
   * Without it: an offline `setItem(k, v1)` queues v1, a later online
   * `setItem(k, v2)` succeeds directly, and the next flush writes v1 back over
   * v2. The queue has to be invalidated by the newer write that superseded it.
   */
  function dequeue(keys: string[], provider: ProviderName): void {
    if (!useOutbox || keys.length === 0) return
    const entries = readOutbox()
    if (entries.length === 0) return
    const drop = new Set(keys)
    const kept = entries.filter(e => !(drop.has(e.key) && e.provider === provider))
    if (kept.length !== entries.length) writeOutbox(kept)
  }

  /**
   * Brings writes still queued for *other* providers up to date with a newer
   * one that did not go to them.
   *
   * An offline `setItem(k, v1)` queues v1 for provider A. If A is then signed
   * out, or cannot hold the next value, `setItem(k, v2)` lands on B only, and
   * the flush would later put v1 on A: older data, with a newer server
   * timestamp, which a resolver then copies over v2 everywhere. The queued
   * entry takes the new value instead.
   *
   * Where the value does not fit, the entry becomes a delete, but only once the
   * value is stored somewhere. While it is merely queued itself, the older copy
   * may be the only one there is, so the entry is just forgotten;
   * `evictStaleCopies` removes that copy when the value is delivered.
   */
  function supersede(
    items: WriteItem[],
    stored: ReadonlySet<string>,
    handled: (provider: ProviderName, key: string) => boolean,
    epoch: number
  ): void {
    if (!useOutbox || epoch !== accountEpoch) return
    const entries = readOutbox()
    if (entries.length === 0) return

    const newer = new Map(items.map(i => [i.key, i.value]))
    const now = Date.now()
    let changed = false

    const next: OutboxEntry[] = []
    for (const entry of entries) {
      const value = newer.get(entry.key)
      const limit = limitForName(entry.provider)
      const fits = value == null || limit == null || fitsWithin(value, limit)
      if (value === undefined || (fits && handled(entry.provider, entry.key))) {
        next.push(entry)
        continue
      }
      if (!fits && !stored.has(entry.key)) {
        // A queued delete stays: the user did remove what is stored there.
        if (entry.value == null) next.push(entry)
        else changed = true
        continue
      }
      changed = true
      next.push({ ...entry, value: fits ? value : null, attempts: 0, enqueuedAt: now, nextAttemptAt: now })
    }
    if (changed) writeOutbox(next)
  }

  // --------------------------------------------------------------- accounts

  /**
   * Bumped when a different account signs in. A write issued before the switch
   * must neither be sent nor queued after it: it is the previous user's data.
   */
  let accountEpoch = 0

  const createdAt = Date.now()
  /** The accounts providers named since this store was created. */
  const seenAccounts = new Map<ProviderName, string>()
  /** The providers found available since this store was created. */
  const seenAvailable = new Set<ProviderName>()

  function readAccounts(): Record<string, string> {
    try {
      const parsed: unknown = JSON.parse(storage.getString(ACCOUNTS_KEY) ?? '{}')
      if (parsed != null && typeof parsed === 'object') return parsed as Record<string, string>
    }
    catch {
      // Unreadable is the same as not known.
    }
    return {}
  }

  function rememberAccount(provider: ProviderName, id: string): void {
    seenAccounts.set(provider, id)
    const accounts = readAccounts()
    if (accounts[provider] === id) return
    storage.set(ACCOUNTS_KEY, JSON.stringify({ ...accounts, [provider]: id }))
  }

  /**
   * Notes who is signed in as a write starts. The id is looked up alongside the
   * write, never ahead of it, so it costs the write no time. An entry queued
   * before the answer arrives carries the last account known.
   */
  function beginWrite(p: CloudProvider, epoch: number): WriteContext {
    const context: WriteContext = { epoch }
    if (useOutbox && p.getAccountId != null)
      p.getAccountId().then(
        (id) => {
          if (id == null || epoch !== accountEpoch) return
          context.accountId = id
          rememberAccount(p.name, id)
        },
        () => undefined
      )
    return context
  }

  function accountSwitched(provider: string): CloudSyncError {
    return cancelled(provider, 'A different account signed in before this write was sent.')
  }

  // ------------------------------------------------------- per-key ordering

  /**
   * Serialises every operation on one (provider, key) pair.
   *
   * Without it a flush could be re-sending a queued v1 while a newer direct
   * `setItem(k, v2)` ran alongside it, and whichever request the server saw
   * last won - so v1 could land on top of v2. Holding the pair for the whole
   * of "send, then update the outbox" makes the two strictly ordered: either
   * the flush sends v1 first and v2 lands after it, or v2 lands first, drops
   * the queued v1, and the flush finds nothing left to send.
   *
   * A batch takes every pair it touches at once. Waiters only ever wait on
   * holders registered before them, so this cannot deadlock - but nothing
   * holding a pair may try to take the same pair again.
   *
   * With `timeoutMs`, a timed-out request releases the pair while the request
   * itself may still be in flight; a promise cannot be cancelled.
   */
  const keyLocks = new Map<string, Promise<void>>()

  async function withKeys<T>(
    provider: ProviderName,
    keys: string[],
    fn: () => Promise<T>
  ): Promise<T> {
    const ids = [...new Set(keys)].map(k => `${provider}\u0000${k}`)
    const before: Promise<void>[] = []
    for (const id of ids) {
      const held = keyLocks.get(id)
      if (held != null) before.push(held)
    }

    let release!: () => void
    const mine = new Promise<void>((resolve) => {
      release = resolve
    })
    for (const id of ids) keyLocks.set(id, mine)

    try {
      if (before.length > 0) await Promise.all(before)
      return await fn()
    }
    finally {
      release()
      for (const id of ids) if (keyLocks.get(id) === mine) keyLocks.delete(id)
    }
  }

  /** Lock namespace for whole store operations, as opposed to one provider's share of one. */
  const WHOLE_STORE = ''

  /**
   * Moves whenever a write to the key starts, and again when it ends. Whoever
   * remembered the count can tell that a write came after, or was still running
   * at the time.
   */
  const writeCounts = new Map<string, number>()

  /** Moves whenever a flush has sent a queued write for the key. */
  const flushCounts = new Map<string, number>()

  function bump(counts: Map<string, number>, keys: string[]): void {
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1)
  }

  /**
   * Runs one public write with its keys held from the moment it was called.
   *
   * The per-provider lock is only reached after probing availability and
   * encoding, and those take a different time for each call, so two `setItem`s
   * in a row for one key could reach it in the wrong order and leave the older
   * value stored. Taken outermost, always before any provider lock.
   */
  function writing<T>(keys: string[], fn: (epoch: number) => Promise<T>): Promise<T> {
    ensureAccountEvents()
    // Whose data this is was decided when the app made the call, not when the
    // write gets its turn.
    const epoch = accountEpoch
    bump(writeCounts, keys)
    return withKeys(WHOLE_STORE, keys, async () => {
      try {
        return await fn(epoch)
      }
      finally {
        bump(writeCounts, keys)
      }
    })
  }

  /** Waits for the writes and repairs running now, not for ones started later. */
  async function runningWrites(): Promise<void> {
    await Promise.all([...keyLocks].filter(([id]) => id.startsWith(`${WHOLE_STORE}\u0000`)).map(([, held]) => held))
  }

  // ------------------------------------------------------------ size rules

  /**
   * The byte ceiling tiering imposes on a provider, or null when it imposes
   * none. This is what routes a value to the right backing store by size.
   *
   * Both thresholds are honoured. Drive stores whole files and has no
   * comparable small ceiling, so it is the destination of last resort.
   */
  function limitForName(name: ProviderName): number | null {
    if (tiering == null) return null
    if (name === 'icloudKV') return tiering.kvMaxBytes
    // Encrypted records are still CKRecords, under the same 1 MB ceiling.
    if (name === 'cloudKit' || name === 'cloudKitEncrypted') return tiering.recordMaxBytes
    return null
  }

  function limitFor(provider: CloudProvider): number | null {
    return limitForName(provider.name)
  }

  function canHold(provider: CloudProvider, value: string): boolean {
    const limit = limitFor(provider)
    return limit == null || fitsWithin(value, limit)
  }

  function assertFitsSomewhere(targets: CloudProvider[], value: string): void {
    if (targets.some(t => canHold(t, value))) return
    const bytes = byteLength(value)
    const largest = Math.max(...targets.map(t => limitFor(t) ?? 0))
    throw new CloudSyncError(
      ErrorCode.PAYLOAD_TOO_LARGE,
      `[RNCloudSync] Value is ${bytes} bytes and does not fit in any configured provider.`,
      { actualBytes: bytes, limitBytes: largest }
    )
  }

  /**
   * Picks the destination for a `failover` write when the preferred provider is
   * too small for the value.
   *
   * Candidates must be both large enough AND currently available: routing to a
   * provider that is configured but unreachable just converts a size problem
   * into a write failure.
   */
  async function providerForSize(
    value: string,
    preferred: CloudProvider
  ): Promise<CloudProvider> {
    if (canHold(preferred, value)) return preferred

    const bytes = byteLength(value)
    for (const name of options.providers) {
      if (name === preferred.name) continue
      const candidate = resolveProvider(name)
      if (!canHold(candidate, value)) continue
      if (!(await isAvailable(candidate))) continue
      return candidate
    }

    throw new CloudSyncError(
      ErrorCode.PAYLOAD_TOO_LARGE,
      `[RNCloudSync] Value is ${bytes} bytes, above the ${limitFor(preferred)}-byte limit for `
      + `'${preferred.name}', and no larger-capacity provider is configured and available. Add `
      + `'cloudKit' or 'googleDrive' to providers.`,
      { limitBytes: limitFor(preferred) ?? undefined, actualBytes: bytes, provider: preferred.name }
    )
  }

  // ----------------------------------------------------------------- reads

  async function readOne(p: CloudProvider, key: string): Promise<ItemWithMeta | null> {
    if (pendingRemovals(p.name).has(key)) return null
    if (p.getItemWithMeta != null) return await run(p, () => p.getItemWithMeta!(key))
    const value = await run(p, () => p.getItem(key))
    return value == null ? null : { value }
  }

  /**
   * Whether the provider could have the key at all. A listing can hold keys only
   * some providers accept, for example ones saved before a stricter provider was
   * added, and asking that one would fail the whole request.
   */
  function accepts(p: CloudProvider, key: string): boolean {
    return findBrokenKeyRule(key, [p.name]) == null
  }

  /**
   * Runs a batched read for the keys the provider accepts and is not about to
   * remove; the others are absent there.
   */
  async function forAccepted<T>(
    p: CloudProvider,
    keys: string[],
    read: (accepted: string[]) => Promise<(T | null)[]>
  ): Promise<(T | null)[]> {
    const removed = pendingRemovals(p.name)
    const accepted = keys.filter(key => accepts(p, key) && !removed.has(key))
    if (accepted.length === keys.length) return await read(keys)
    if (accepted.length === 0) return keys.map(() => null)
    const values = await read(accepted)
    const byKey = new Map(accepted.map((key, i) => [key, values[i]]))
    return keys.map(key => byKey.get(key) ?? null)
  }

  async function readBatch(p: CloudProvider, keys: string[]): Promise<(string | null)[]> {
    if (p.multiGet != null) return await run(p, () => p.multiGet!(keys))
    return await mapLimit(keys, READ_CONCURRENCY, key => run(p, () => p.getItem(key)))
  }

  /**
   * A batched read for a resolver, with server timestamps when the resolver
   * uses them - so `multiGet` resolves exactly as `getItem` does. Stays one
   * request per provider when the resolver ignores timestamps, or when the
   * provider can batch them.
   */
  async function readBatchForResolve(
    p: CloudProvider,
    keys: string[],
    withMeta: boolean
  ): Promise<(ItemWithMeta | null)[]> {
    if (withMeta) {
      if (p.multiGetWithMeta != null) return await run(p, () => p.multiGetWithMeta!(keys))
      if (p.getItemWithMeta != null) return await mapLimit(keys, READ_CONCURRENCY, key => readOne(p, key))
    }
    const values = await readBatch(p, keys)
    return values.map(value => (value == null ? null : { value }))
  }

  /** The listings of every reachable provider, and the failures of those that could not list. */
  async function listKeys(): Promise<{ keys: string[]; listed: number; errors: CloudSyncError[] }> {
    const targets = await allAvailable()
    const seen = new Set<string>()
    const errors: CloudSyncError[] = []
    const listings = await Promise.all(targets.map(async (p) => {
      try {
        const keys = await run(p, () => p.getAllKeys())
        const removed = pendingRemovals(p.name)
        return removed.size === 0 ? keys : keys.filter(key => !removed.has(key))
      }
      catch (e) {
        errors.push(normalizeError(e, p.name))
        return null
      }
    }))
    let listed = 0
    for (const keys of listings) {
      if (keys == null) continue
      listed += 1
      for (const key of keys) seen.add(key)
    }
    for (const e of errors) reportError(e)
    if (listed === 0) throw errors[0] ?? noneAvailable()
    return { keys: [...seen], listed, errors }
  }

  // ---------------------------------------------------------------- writes

  /** Sends items to one provider, batched when it can. All are sets, or all are deletes. */
  function send(p: CloudProvider, items: WriteItem[]): Promise<void> {
    if (items.length === 1) {
      const { key, value } = items[0]
      return run(p, () => (value == null ? p.removeItem(key) : p.setItem(key, value)))
    }
    return items[0].value == null
      ? run(p, () => p.multiRemove!(items.map(i => i.key)))
      : run(p, () => p.multiSet!(items.map(i => [i.key, i.value!])))
  }

  function canBatch(p: CloudProvider, deletes: boolean): boolean {
    return (deletes ? p.multiRemove : p.multiSet) != null
  }

  /**
   * One destination's share of a write, under that destination's lock. Never
   * rejects: each key comes back as stored, queued, or refused with an error.
   */
  async function deliver(target: CloudProvider, items: WriteItem[], epoch: number): Promise<Outcome[]> {
    if (items.length === 0) return []
    if (items.length > 1 && !canBatch(target, items[0].value == null))
      return await mapLimit(items, WRITE_CONCURRENCY, async item => (await deliver(target, [item], epoch))[0])

    const context = beginWrite(target, epoch)
    const keys = items.map(i => i.key)

    return await withKeys(target.name, keys, async () => {
      if (context.epoch !== accountEpoch) {
        const error = accountSwitched(target.name)
        return items.map(() => ({ status: 'refused' as const, error }))
      }
      try {
        await send(target, items)
        // This write supersedes anything queued for the same destination.
        dequeue(keys, target.name)
        return items.map(() => DONE)
      }
      catch (e) {
        const whole = normalizeError(e, target.name)
        const failed = failuresOf(whole, target.name)
        // Checked again: a write that outlived an account switch belongs to the
        // previous user, so it must not wait in the new one's queue.
        const mayQueue = useOutbox && context.epoch === accountEpoch
        const outcomes = keys.map((key): Outcome => {
          const error = failed == null ? whole : failed.get(key)
          if (error == null) return DONE
          return { status: mayQueue && isRetryable(error) ? 'queued' : 'refused', error }
        })

        dequeue(keys.filter((_, i) => outcomes[i].status === 'done'), target.name)
        const codes = new Map(keys.map((key, i) => [key, outcomes[i].error?.code ?? '']))
        enqueue(
          items.filter((_, i) => outcomes[i].status === 'queued'),
          target.name,
          context,
          key => codes.get(key)!
        )
        return outcomes
      }
    })
  }

  /** Per-key errors of a partly failed batch, or null when it failed as a whole. */
  function failuresOf(error: CloudSyncError, provider: string): Map<string, CloudSyncError> | null {
    if (error.failures == null || error.failures.length === 0) return null
    return new Map(error.failures.map(f => [f.key, normalizeError(f.error, provider)]))
  }

  /**
   * Removes keys from providers that are reachable but cannot hold the value.
   *
   * Without this, `mirror` plus tiering strands stale data: a value that grows
   * past `kvMaxBytes` is written to CloudKit and Drive and *skipped* on the
   * key-value store, which keeps the older, smaller copy. A read with no
   * resolver prefers that provider and returns the stale value forever, and
   * read repair never cleans it up because it applies the same size guard.
   * The copy the value no longer fits in has to go.
   *
   * Best effort: a retryable failure is queued, anything else is reported. The
   * value itself did land somewhere.
   */
  async function evictWhereTooLarge(
    targets: CloudProvider[],
    items: WriteItem[],
    epoch: number
  ): Promise<void> {
    await Promise.all(targets.map(async (target) => {
      const stale = items.filter(i => i.value != null && !canHold(target, i.value))
      reportOutcomes(await deliver(target, stale.map(i => ({ key: i.key, value: null })), epoch))
    }))
  }

  /** {@link evictWhereTooLarge} at every available provider but the one that has the values now. */
  async function evictElsewhere(from: CloudProvider, items: WriteItem[], epoch: number): Promise<void> {
    const large = items.filter(i => i.value != null && options.providers.some((name) => {
      const limit = limitForName(name)
      return name !== from.name && limit != null && !fitsWithin(i.value!, limit)
    }))
    if (large.length === 0) return
    const present = await allAvailable()
    await evictWhereTooLarge(present.filter(p => p.name !== from.name), large, epoch)
    queueEvictions([from, ...present], large, epoch)
  }

  /** {@link evictWhereTooLarge} for the providers that are signed out right now. */
  function queueEvictions(present: CloudProvider[], items: WriteItem[], epoch: number): void {
    queueRemovals(present, epoch, (name) => {
      const limit = limitForName(name)
      return items.filter(i => i.value != null && limit != null && !fitsWithin(i.value, limit)).map(i => i.key)
    })
  }

  /** Tells `onError` about every failure of a write, once per distinct error. */
  function reportOutcomes(outcomes: Outcome[]): void {
    for (const error of new Set(outcomes.map(o => o.error))) if (error != null) reportError(error)
  }

  /**
   * Writes or deletes items at every target.
   *
   * Succeeds for a key if at least one destination took it, because one good
   * copy plus a queued retry is a better outcome than rejecting a write the user
   * has already been told about. Retryable failures go to the outbox per
   * provider, so they converge without re-sending to the ones that already
   * succeeded.
   *
   * Rejects when some key was stored nowhere and refused somewhere - silence
   * there would be the false success this package exists to avoid.
   */
  async function writeMany(
    targets: CloudProvider[],
    items: WriteItem[],
    epoch: number
  ): Promise<void> {
    // Nowhere to delete from is a failed delete too, not a completed one.
    if (targets.length === 0) throw noneAvailable()
    for (const { value } of items) if (value != null) assertFitsSomewhere(targets, value)

    const stored = new Set<string>()
    const queued = new Set<string>()
    /** Provider and key pairs that took the write, or have it queued. */
    const handled = new Set<string>()
    const refused = new Map<string, CloudSyncError>()

    async function at(target: CloudProvider): Promise<void> {
      const mine = items.filter(i => (i.value == null ? accepts(target, i.key) : canHold(target, i.value)))
      const outcomes = await deliver(target, mine, epoch)
      mine.forEach(({ key }, i) => {
        const { status, error } = outcomes[i]
        if (status !== 'refused') handled.add(pairId(target.name, key))
        if (status === 'done') stored.add(key)
        else if (status === 'queued') queued.add(key)
        else if (!refused.has(key)) refused.set(key, error!)
      })
      reportOutcomes(outcomes)
    }

    // The preferred provider first: if the process dies part way, the copy that
    // landed is the one reads reach first. The rest have no order to keep.
    const [preferred, ...others] = targets
    if (items[0].value == null) {
      await Promise.all(targets.map(at))
    }
    else {
      await at(preferred)
      await Promise.all(others.map(at))
    }

    // Only once a value has a home somewhere: dropping the old copy first would
    // open a window in which the key exists nowhere.
    await evictWhereTooLarge(targets, items.filter(i => stored.has(i.key)), epoch)
    supersede(
      items.filter(i => stored.has(i.key) || queued.has(i.key)),
      stored,
      (provider, key) => handled.has(pairId(provider, key)),
      epoch
    )
    const landed = items.filter(i => stored.has(i.key) || queued.has(i.key))
    queueRemovals(targets, epoch, () => landed.filter(i => i.value == null).map(i => i.key))
    queueEvictions(targets, landed.filter(i => stored.has(i.key)), epoch)

    for (const { key } of items) {
      const error = refused.get(key)
      if (error != null && !stored.has(key)) throw error
    }
  }

  /** `failover`: each value goes to the one provider picked for its size. */
  async function writeRouted(items: WriteItem[], epoch: number): Promise<void> {
    const preferred = await primary()
    const routes = new Map<CloudProvider, WriteItem[]>()
    // Every route is settled before anything is sent, so a value that fits
    // nowhere rejects without half the batch having been written.
    for (const item of items) {
      const target = await providerForSize(item.value!, preferred)
      const route = routes.get(target)
      if (route == null) routes.set(target, [item])
      else route.push(item)
    }

    let refused: CloudSyncError | undefined

    await Promise.all([...routes].map(async ([target, mine]) => {
      const outcomes = await deliver(target, mine, epoch)
      const accepted = outcomes.filter(o => o.status !== 'refused')
      reportOutcomes(accepted)
      refused ??= outcomes.find(o => o.status === 'refused')?.error

      // Tiering routed these past other providers, which may still hold an older,
      // smaller copy - and reads can reach those first. Without this, a value
      // that grows past `kvMaxBytes` reads back stale forever.
      const done = mine.filter((_, i) => outcomes[i].status === 'done')
      await evictElsewhere(target, done, epoch)
      supersede(
        mine.filter((_, i) => outcomes[i].status !== 'refused'),
        new Set(done.map(i => i.key)),
        provider => provider === target.name,
        epoch
      )
    }))

    if (refused != null) throw refused
  }

  /**
   * Writes the resolved value back to providers that disagreed, and to
   * reachable providers that were missing it entirely.
   *
   * A provider the winner no longer fits in has its stale copy removed instead
   * of being silently left holding it - see {@link evictWhereTooLarge}.
   *
   * The outbox is consulted per provider, under that provider's lock for the
   * key. A queued write there is this device's own pending value, so it is
   * weighed as one more candidate:
   *
   *   - if the resolver still prefers the winner, the queued write is older
   *     news - it is dropped once the repair lands, or the next flush would
   *     put it back on top of the repaired value;
   *   - if the resolver prefers the queued value, that provider is left alone
   *     and the outbox delivers it;
   *   - a queued delete, at any provider, stops the repair: it would resurrect
   *     a value the user removed.
   *
   * A repair is only as good as the read behind it. When this device has
   * written the key since that read began, directly or by a flush, the winner may be older than what is
   * stored by now, so the repair is dropped. It holds the key's store-wide lock,
   * so a write issued while it runs lands after it.
   */
  async function repair(
    resolve: ResolveFn,
    key: string,
    winner: string,
    candidates: ResolveCandidate[],
    reachable: Map<ProviderName, CloudProvider>,
    snapshot: ReadSnapshot
  ): Promise<void> {
    const overtaken = (): boolean =>
      snapshot.epoch !== accountEpoch
      || (writeCounts.get(key) ?? 0) !== snapshot.writes.get(key)
      || (flushCounts.get(key) ?? 0) !== snapshot.flushes.get(key)
    if (overtaken()) return
    // The user removed the key, and some provider has yet to hear of it. The
    // winner is the copy waiting there to be deleted.
    if (readOutbox().some(e => e.key === key && e.value == null)) return

    const byProvider = new Map(candidates.map(c => [c.provider, c.value]))
    const stored = await encode(key, winner)

    await Promise.all([...reachable].map(async ([name, provider]) => {
      await withKeys(name, [key], async () => {
        try {
          if (overtaken()) return
          const queued = readOutbox().find(e => e.provider === name && e.key === key)
          if (queued != null) {
            const pending = await decode(key, queued.value!)
            const pick = resolve([
              ...candidates,
              { provider: name, value: pending, modifiedAt: queued.enqueuedAt },
            ])
            if (pick !== winner) return
          }

          if (byProvider.get(name) !== winner)
            if (canHold(provider, stored))
              await run(provider, () => provider.setItem(key, stored))

            else if (byProvider.has(name))
              await run(provider, () => provider.removeItem(key))

          if (queued != null) dequeue([key], name)
        }
        catch (e) {
          reportError(normalizeError(e, name))
        }
      })
    }))
  }

  /** What the store looked like when a read began - see {@link repair}. */
  interface ReadSnapshot {
    epoch: number
    writes: Map<string, number>
    flushes: Map<string, number>
  }

  function snapshotOf(keys: string[]): ReadSnapshot {
    return {
      epoch: accountEpoch,
      writes: new Map(keys.map(k => [k, writeCounts.get(k) ?? 0])),
      flushes: new Map(keys.map(k => [k, flushCounts.get(k) ?? 0])),
    }
  }

  /** False when every provider read already holds the winner and nothing is queued for the key. */
  function needsRepair(
    key: string,
    winner: string,
    candidates: ResolveCandidate[],
    reachable: Map<ProviderName, CloudProvider>
  ): boolean {
    return candidates.length < reachable.size
      || candidates.some(c => c.value !== winner)
      || readOutbox().some(e => e.key === key && reachable.has(e.provider))
  }

  /** Resolves one key's candidates and, if configured, starts read repair. */
  function settle(
    resolve: ResolveFn,
    key: string,
    candidates: ResolveCandidate[],
    reachable: Map<ProviderName, CloudProvider>,
    snapshot: ReadSnapshot
  ): string | null {
    const winner = resolve(candidates)
    if (winner == null) return null

    // Best-effort convergence. Never fails the read - the caller already has
    // the right answer, and a failed repair only costs another resolve later.
    if (repairOnRead && needsRepair(key, winner, candidates, reachable))
      void withKeys(
        WHOLE_STORE, [key], () => repair(resolve, key, winner, candidates, reachable, snapshot)
      ).catch((e: unknown) => {
        reportError(normalizeError(e))
      })

    return winner
  }

  // ---------------------------------------------------------------- events

  const remoteListeners = new Set<(e: RemoteChangeEvent) => void>()
  const accountListeners = new Set<(e: AccountChangeEvent) => void>()
  let remoteSubscriptions: Unsubscribe[] | null = null
  let accountSubscriptions: Unsubscribe[] | null = null
  let disposed = false
  let flushing: Promise<FlushResult> | null = null

  /** Subscribes to one kind of event on every configured provider. */
  function subscribeAll(subscribe: (p: CloudProvider) => Unsubscribe | undefined): Unsubscribe[] {
    const subscriptions: Unsubscribe[] = []
    for (const name of options.providers) {
      let p: CloudProvider
      try {
        p = resolveProvider(name)
      }
      catch {
        // An unregistered provider is reported loudly by every other path;
        // subscription should not be the thing that throws first.
        continue
      }
      const unsubscribe = subscribe(p)
      if (unsubscribe != null) subscriptions.push(unsubscribe)
    }
    return subscriptions
  }

  /**
   * Remote changes are followed only while somebody listens: for Drive a
   * subscription is a polling loop, and it has to stop with the last listener.
   *
   * Lazy because `createCloudStore` is often called at module scope, before the
   * native module or a Drive token exists.
   */
  function followRemoteChanges(): void {
    remoteSubscriptions ??= subscribeAll(p => p.onRemoteChange?.((e) => {
      for (const l of [...remoteListeners]) notify(() => l(e))
    }))
  }

  function unfollowRemoteChanges(): void {
    for (const un of remoteSubscriptions ?? []) un()
    remoteSubscriptions = null
  }

  /**
   * Account events are followed from the first operation on, listeners or not:
   * the store has to empty its queue on an account switch even in an app that
   * never asked to hear about one.
   */
  function ensureAccountEvents(): void {
    if (!disposed) followAccountChanges()
  }

  function followAccountChanges(): void {
    accountSubscriptions ??= subscribeAll(p => p.onAccountChange?.((e) => {
      if (isDuplicateAccountEvent(e)) return
      handleAccountChange(e)
      for (const l of [...accountListeners]) notify(() => l(e))
    }))
  }

  function unfollowAccountChanges(): void {
    for (const un of accountSubscriptions ?? []) un()
    accountSubscriptions = null
  }

  /**
   * Collapses the same account event arriving from several providers at once.
   *
   * On Apple platforms `icloudKV` and `cloudKit` both listen to the same two
   * system notifications and relabel them with their own provider name -
   * correctly, because an Apple ID change matters to both. The consequence is
   * that a store configured with both delivers one system event to app
   * listeners twice.
   *
   * Deduplicated on the event's content rather than its provider, over a short
   * window: the providers emit within the same tick, so anything that looks
   * identical that soon after is the same underlying notification. A genuine
   * second change of the same shape inside the window is vanishingly unlikely,
   * and would only cost a repeat of work that is already idempotent.
   */
  const ACCOUNT_EVENT_DEDUPE_MS = 250
  let lastAccountEvent: { key: string; at: number } | null = null

  function isDuplicateAccountEvent(e: AccountChangeEvent): boolean {
    const key = `${e.status}\u0000${String(e.identityChanged)}`
    const now = Date.now()
    const seen = lastAccountEvent != null
      && lastAccountEvent.key === key
      && now - lastAccountEvent.at < ACCOUNT_EVENT_DEDUPE_MS

    lastAccountEvent = { key, at: now }
    return seen
  }

  /**
   * The store's own reaction to an account event.
   *
   * A different Apple ID or Google account is now signed in, so three pieces of
   * state belong to somebody who is no longer here: memoised availability,
   * whatever the providers cached (Drive file ids, CloudKit reachability), and
   * the outbox. Queued writes are the dangerous one - an entry carries no
   * account identity, so flushing after a switch would write the previous
   * user's data into the new user's account.
   */
  function handleAccountChange(e: AccountChangeEvent): void {
    invalidateAvailability()
    if (!e.identityChanged) return
    accountEpoch += 1
    seenAccounts.clear()
    seenAvailable.clear()
    if (useOutbox && Object.keys(readAccounts()).length > 0) storage.set(ACCOUNTS_KEY, '{}')

    for (const name of options.providers)
      try {
        resolveProvider(name).clearCaches?.()
      }
      catch {
        // Nothing to clear on a provider that will not resolve.
      }

    const pending = readOutbox()
    if (pending.length === 0) return
    writeOutbox([])
    for (const entry of pending) reportDropped(entry, 'accountChanged')
  }

  // ------------------------------------------------------------------ read

  /**
   * Reads one key across the configured providers.
   *
   * Returns `{ found: false }` only when at least one provider was reachable
   * and none of them held the key. When *nothing* was reachable the caller is
   * told, because resolving `null` there is indistinguishable from "no such
   * key" - and the documented first-launch recipe reacts to `null` by seeding
   * empty state, which is how a signed-out user's real backup gets overwritten.
   */
  async function readAcross(
    key: string
  ): Promise<{ found: boolean; value: string | null; reachedAny: boolean }> {
    ensureAccountEvents()
    let lastError: unknown = null
    let reachedAny = false

    // No resolver: first non-null wins and we stop looking. Cheap, and right
    // when only one population of devices ever writes.
    if (resolveValue == null) {
      for (const name of options.providers) {
        const p = resolveProvider(name)
        try {
          if (!(await isAvailable(p))) continue
          const hit = await readOne(p, key)
          reachedAny = true
          if (hit != null) return { found: true, value: await decode(key, hit.value), reachedAny }
        }
        catch (e) {
          lastError = e
        }
      }
      if (lastError != null) throw normalizeError(lastError)
      return { found: false, value: null, reachedAny }
    }

    // With a resolver: consult every available provider, because the first one
    // holding a value is not necessarily holding the newest. This is what makes
    // sync work in both directions across a mixed fleet.
    const snapshot = snapshotOf([key])
    const answers = await Promise.all(options.providers.map(async (name) => {
      const p = resolveProvider(name)
      try {
        if (!(await isAvailable(p))) return null
        const hit = await readOne(p, key)
        const value = hit == null ? null : await decode(key, hit.value)
        return { p, value, modifiedAt: hit?.modifiedAt }
      }
      catch (e) {
        lastError = e
        return null
      }
    }))

    const candidates: ResolveCandidate[] = []
    // Only a provider we actually read from is a repair target. Marking it
    // reachable before the read meant a provider whose read merely failed
    // - a transient network blip - was repaired too, overwriting whatever
    // it held with another provider's value. If the copy we could not read
    // was the newer one, that silently destroyed it.
    const reachable = new Map<ProviderName, CloudProvider>()
    for (const answer of answers) {
      if (answer == null) continue
      reachedAny = true
      reachable.set(answer.p.name, answer.p)
      if (answer.value != null)
        candidates.push({ provider: answer.p.name, value: answer.value, modifiedAt: answer.modifiedAt })
    }

    if (candidates.length === 0) {
      if (lastError != null) throw normalizeError(lastError)
      return { found: false, value: null, reachedAny }
    }

    const winner = settle(resolveValue, key, candidates, reachable, snapshot)
    if (winner == null) return { found: false, value: null, reachedAny }
    return { found: true, value: winner, reachedAny }
  }

  /**
   * Batched read without a resolver: each provider is asked only for the keys
   * still unanswered, so a second one is consulted for the tail rather than for
   * everything.
   */
  async function readFirst(keys: string[]): Promise<Map<string, string>> {
    const answers = new Map<string, string>()
    let outstanding = keys
    let reachedAny = false
    let lastError: unknown = null
    // Copies that are there but cannot be decoded, which says nothing about the other keys.
    const unreadable = new Map<string, unknown>()

    for (const name of options.providers) {
      if (outstanding.length === 0) break
      const p = resolveProvider(name)
      try {
        if (!(await isAvailable(p))) continue
        const asked = outstanding
        const values = await forAccepted(p, asked, some => readBatch(p, some))
        reachedAny = true
        const decoded = await Promise.all(asked.map(async (key, i) => {
          const raw = values[i]
          if (raw == null) return null
          try {
            return await decode(key, raw)
          }
          catch (e) {
            // Another provider may have a good copy.
            unreadable.set(key, e)
            return null
          }
        }))
        outstanding = asked.filter((key, i) => {
          const value = decoded[i]
          if (value != null) answers.set(key, value)
          return value == null
        })
      }
      catch (e) {
        // Leave those keys outstanding for the next provider.
        lastError = e
      }
    }

    // Same contract as `getItem`: null means the key does not exist. A key
    // nobody answered while a provider was failing is unknown, not absent.
    if (outstanding.length > 0) {
      if (lastError != null) throw normalizeError(lastError)
      if (!reachedAny) throw noneAvailable()
      for (const key of outstanding) if (unreadable.has(key)) throw normalizeError(unreadable.get(key))
    }
    return answers
  }

  /**
   * Batched read with a resolver. Every provider's copy of every key is needed,
   * so there is no early exit - but each provider is one batched request, all of
   * them at once. Builds the same candidates `getItem` would, timestamps
   * included, so the two reads cannot resolve a key differently.
   */
  async function readResolved(
    resolve: ResolveFn,
    keys: string[]
  ): Promise<Map<string, string | null>> {
    const snapshot = snapshotOf(keys)
    const withMeta = resolve.usesModifiedAt !== false
    let lastError: unknown = null
    const unreadable = new Map<string, unknown>()

    const copies = await Promise.all(options.providers.map(async (name) => {
      const p = resolveProvider(name)
      try {
        if (!(await isAvailable(p))) return null
        const hits = await forAccepted(p, keys, some => readBatchForResolve(p, some, withMeta))
        // Undefined marks a copy that is there but cannot be decoded. Only that
        // key is lost to this provider, not the rest of the batch.
        const values = await Promise.all(keys.map(async (key, i) => {
          const hit = hits[i]
          if (hit == null) return null
          try {
            return await decode(key, hit.value)
          }
          catch (e) {
            unreadable.set(key, e)
            return undefined
          }
        }))
        return { p, hits, values }
      }
      catch (e) {
        lastError = e
        return null
      }
    }))

    if (copies.every(c => c == null)) throw lastError == null ? noneAvailable() : normalizeError(lastError)

    const answers = new Map<string, string | null>()
    keys.forEach((key, i) => {
      const candidates: ResolveCandidate[] = []
      const reachable = new Map<ProviderName, CloudProvider>()
      for (const copy of copies) {
        // Only a copy that was read is a repair target - see `readAcross`.
        const value = copy?.values[i]
        if (copy == null || value === undefined || !accepts(copy.p, key)) continue
        reachable.set(copy.p.name, copy.p)
        if (value != null)
          candidates.push({ provider: copy.p.name, value, modifiedAt: copy.hits[i]?.modifiedAt })
      }
      if (candidates.length > 0) answers.set(key, settle(resolve, key, candidates, reachable, snapshot))
      // Unknown rather than absent - see `readFirst`.
      else if (lastError != null) throw normalizeError(lastError)
      else if (unreadable.has(key)) throw normalizeError(unreadable.get(key))
      else answers.set(key, null)
    })
    return answers
  }

  // ------------------------------------------------------------------ API

  /** `multiGet` without the key check, for keys that came from a listing. */
  async function readMany(keys: string[]): Promise<[string, string | null][]> {
    const wanted = [...new Set(keys)]
    const answers = resolveValue == null
      ? await readFirst(wanted)
      : await readResolved(resolveValue, wanted)
    return keys.map(k => [k, answers.get(k) ?? null])
  }

  /** `multiRemove` without the key check, for keys that came from a listing. */
  async function removeMany(keys: string[]): Promise<void> {
    // Every available provider, in both modes - see `removeItem`.
    const wanted = [...new Set(keys)]
    await writing(wanted, async (epoch) => {
      await writeMany(await allAvailable(), wanted.map(key => ({ key, value: null })), epoch)
    })
  }

  const store: CloudStore = {
    getItem: async (key: string) => {
      checkKey(key)
      const result = await readAcross(key)
      // Nothing was reachable, so this is not an absent key - it is an unknown
      // one. Saying `null` here is the false negative the error contract exists
      // to prevent.
      if (!result.reachedAny) throw noneAvailable()
      return result.found ? result.value : null
    },

    setItem: async (key: string, value: string) => {
      checkKey(key)
      await writing([key], async (epoch) => {
        const items = [{ key, value: await encode(key, value) }]
        if (writeMode === 'failover') await writeRouted(items, epoch)
        else await writeMany(await allAvailable(), items, epoch)
      })
    },

    removeItem: async (key: string) => {
      checkKey(key)
      // A delete has to reach every provider reads fall through to, in both
      // modes. Mirror wrote everywhere; failover may have written to a later
      // provider too - because the preferred one was down at the time, or
      // because tiering routed a large value past it. Removing from only the
      // preferred provider leaves that copy behind for reads to resurrect.
      await writing([key], async (epoch) => {
        await writeMany(await allAvailable(), [{ key, value: null }], epoch)
      })
    },

    getAllKeys: async () => {
      ensureAccountEvents()
      // A provider that cannot list does not hide the ones that can, but it is
      // reported. None of them answering is a failure, not an empty store.
      return (await listKeys()).keys
    },

    multiGet: async (keys: string[]) => {
      for (const key of keys) checkKey(key)
      if (keys.length === 0) return []
      ensureAccountEvents()
      return await readMany(keys)
    },

    multiSet: async (entries: [string, string][]) => {
      for (const [key] of entries) checkKey(key)
      if (entries.length === 0) return

      // The last pair for a key wins, as it would one `setItem` at a time.
      // CloudKit rejects a batch that names the same record twice.
      const latest = new Map(entries)
      await writing([...latest.keys()], async (epoch) => {
        const items = await Promise.all(
          [...latest].map(async ([key, value]) => ({ key, value: await encode(key, value) }))
        )
        if (writeMode === 'failover') await writeRouted(items, epoch)
        else await writeMany(await allAvailable(), items, epoch)
      })
    },

    multiRemove: async (keys: string[]) => {
      for (const key of keys) checkKey(key)
      if (keys.length === 0) return
      await removeMany(keys)
    },

    clear: async () => {
      ensureAccountEvents()
      await runningWrites()
      // A write still queued is in no listing, and would arrive after the clear.
      // Looked up on both sides of the listing, since a flush may be moving it.
      const queued = (): string[] => readOutbox().map(e => e.key)
      const before = queued()
      const { keys: listed, errors } = await listKeys()
      const keys = [...new Set([...listed, ...before, ...queued()])]
      if (keys.length > 0) await removeMany(keys)
      // What was found is gone, but a provider that could not list may still
      // hold data. Resolving would report a deletion that did not happen.
      if (errors.length > 0) throw errors[0]
      return { removed: keys }
    },

    getAllItems: async () => {
      const keys = await store.getAllKeys()
      if (keys.length === 0) return {}

      const out: Record<string, string> = {}
      // Keys come from provider listings; a file named `__proto__` must land
      // as an entry, not be swallowed by the prototype setter.
      for (const [key, value] of await readMany(keys))
        if (value != null) setOwn(out, key, value)

      return out
    },

    getQuota: async () => {
      const quotas = await Promise.all(options.providers.map(async (name) => {
        const p = resolveProvider(name)
        if (p.getQuota == null) return null
        try {
          return (await isAvailable(p)) ? await run(p, () => p.getQuota!()) : null
        }
        catch (e) {
          reportError(normalizeError(e, name))
          return null
        }
      }))
      return quotas.filter((q): q is QuotaInfo => q != null)
    },

    migrate: async ({ from, to, continueOnError = true, filter, onProgress }) => {
      const src = resolveProvider(from)
      const dst = resolveProvider(to)
      const removed = pendingRemovals(from)
      const all = (await run(src, () => src.getAllKeys())).filter(key => !removed.has(key))
      const keys = filter == null ? all : all.filter(filter)

      const outcomes = new Map<string, 'copied' | 'skipped' | CloudSyncError>()
      const settleKey = (key: string, outcome: 'copied' | 'skipped' | CloudSyncError): void => {
        outcomes.set(key, outcome)
        if (outcome instanceof CloudSyncError) reportError(outcome)
        if (onProgress != null) notify(() => onProgress(outcomes.size, keys.length))
      }

      const epoch = accountEpoch
      const switched = (): boolean => epoch !== accountEpoch

      // Values move verbatim. Both ends sit behind the same codec, so decoding
      // on the way out only to re-encode on the way in would be wasted work -
      // and, for a codec with a random nonce, would rewrite every byte.
      const copyOne = async (key: string): Promise<void> => {
        // Which end failed, so the error names the provider that raised it.
        let side: ProviderName = from
        try {
          await writing([key], async () => {
            if (switched()) throw accountSwitched(from)
            const value = await run(src, () => src.getItem(key))
            if (value == null) return settleKey(key, 'skipped')
            side = to
            // Read from one account, so it must not land in another's.
            if (switched()) throw accountSwitched(to)
            await withKeys(to, [key], () => run(dst, () => dst.setItem(key, value)))
            settleKey(key, 'copied')
          })
        }
        catch (e) {
          settleKey(key, normalizeError(e, side))
        }
      }

      /** One batch, or false when it failed as a whole and has to go key by key. */
      const copyBatch = async (batch: string[]): Promise<boolean> =>
        await writing(batch, async () => {
          try {
            const values = await run(src, () => src.multiGet!(batch))
            const found: [string, string][] = []
            batch.forEach((key, i) => {
              const value = values[i]
              if (value != null) found.push([key, value])
            })
            if (switched()) return false
            if (found.length > 0)
              await withKeys(to, found.map(([k]) => k), () => run(dst, () => dst.multiSet!(found)))
            const present = new Set(found.map(([k]) => k))
            for (const key of batch) settleKey(key, present.has(key) ? 'copied' : 'skipped')
            return true
          }
          catch {
            return false
          }
        })

      if (!continueOnError) {
        // One at a time, so nothing past the failure has been touched.
        for (const key of keys) {
          await copyOne(key)
          if (outcomes.get(key) instanceof CloudSyncError) break
        }
      }
      else if (src.multiGet != null && dst.multiSet != null) {
        for (const batch of chunk(keys, MIGRATE_BATCH))
          if (!(await copyBatch(batch))) await mapLimit(batch, WRITE_CONCURRENCY, copyOne)
      }
      else {
        await mapLimit(keys, WRITE_CONCURRENCY, copyOne)
      }

      const copied: string[] = []
      const skipped: string[] = []
      const failed: { key: string; error: CloudSyncError }[] = []
      for (const key of keys) {
        const outcome = outcomes.get(key)
        if (outcome === 'copied') copied.push(key)
        else if (outcome === 'skipped') skipped.push(key)
        else if (outcome != null) failed.push({ key, error: outcome })
      }
      return { copied, skipped, failed }
    },

    flushOutbox: async () => {
      // Two flushes at once - a reconnect and a foreground firing together -
      // would each snapshot the queue and each re-send every entry in it.
      if (flushing != null) return await flushing
      ensureAccountEvents()
      flushing = drain().finally(() => {
        flushing = null
      })
      return await flushing
    },

    pendingWrites: () => readOutbox().map(e => ({ ...e })),

    discardPendingWrites: (filter) => {
      const entries = readOutbox()
      const kept: OutboxEntry[] = []
      const removed: OutboxEntry[] = []
      for (const entry of entries)
        if (filter == null || filter(entry)) removed.push(entry)
        else kept.push(entry)

      if (removed.length === 0) return 0
      writeOutbox(kept)
      for (const entry of removed) reportDropped(entry, 'discarded')
      return removed.length
    },

    registerProvider: (provider: CloudProvider) => {
      custom.set(provider.name, provider)
      invalidateAvailability(provider.name)
      // A provider registered after the first subscription would otherwise
      // never be listened to. Cheapest correct fix is to resubscribe.
      if (remoteSubscriptions != null) {
        unfollowRemoteChanges()
        followRemoteChanges()
      }
      if (accountSubscriptions != null) {
        unfollowAccountChanges()
        followAccountChanges()
      }
    },

    onRemoteChange: (listener) => {
      // Its own entry per call, so adding one function twice takes two removals.
      const own = (e: RemoteChangeEvent): void => listener(e)
      remoteListeners.add(own)
      followRemoteChanges()
      return () => {
        remoteListeners.delete(own)
        if (remoteListeners.size === 0) unfollowRemoteChanges()
      }
    },

    onAccountChange: (listener) => {
      const own = (e: AccountChangeEvent): void => listener(e)
      accountListeners.add(own)
      followAccountChanges()
      return () => {
        accountListeners.delete(own)
      }
    },

    dispose: () => {
      disposed = true
      unfollowRemoteChanges()
      unfollowAccountChanges()
      remoteListeners.clear()
      accountListeners.clear()
      detachAutoFlush?.()
      detachAutoFlush = null
    },
  }

  // Attached last, so the store it flushes is fully built by the time the first
  // foreground event or timer tick can reach it.
  let detachAutoFlush: Unsubscribe | null = null
  if (options.autoFlush != null && options.autoFlush !== false)
    detachAutoFlush = attachAutoFlush(
      () => store.flushOutbox(),
      options.autoFlush === true ? {} : options.autoFlush
    )

  /**
   * Sends every queued write that is due, provider by provider and in batches.
   *
   * Every change to the queue is applied to storage as it happens, against
   * whatever the queue holds by then. The queue moves while a flush waits on the
   * network: a newer write replaces an entry, `discardPendingWrites` removes
   * one, an account switch empties it. An entry no longer queued is neither sent
   * nor written back.
   */
  async function drain(): Promise<FlushResult> {
    const dropped: DroppedWrite[] = []
    let drained = 0

    function drop(entries: OutboxEntry[], reason: DropReason, error?: CloudSyncError): void {
      const live = stillQueued(entries)
      rewrite(new Map(live.map(e => [entryId(e), null])))
      for (const entry of live) {
        dropped.push({ entry, reason, error })
        reportDropped(entry, reason, error)
      }
    }

    const byProvider = new Map<ProviderName, OutboxEntry[]>()
    for (const entry of readOutbox()) {
      const group = byProvider.get(entry.provider)
      if (group == null) byProvider.set(entry.provider, [entry])
      else group.push(entry)
    }

    async function drainProvider(name: ProviderName, all: OutboxEntry[]): Promise<void> {
      const now = Date.now()
      drop(all.filter(e => now - e.enqueuedAt > maxAgeMs), 'expired')
      let due = all.filter(e => now - e.enqueuedAt <= maxAgeMs && e.nextAttemptAt <= now)
      if (due.length === 0) return

      let p: CloudProvider
      try {
        p = resolveProvider(name)
      }
      catch (e) {
        // The provider it targeted is gone. Nothing will ever drain this.
        drop(due, 'notRetryable', normalizeError(e, name))
        return
      }

      // Asked afresh: a flush usually follows a reconnect or a sign-in, right
      // when a remembered "no" is wrong. Unavailable means signed out, so there
      // is nobody to deliver to; the writes wait, without using up attempts.
      invalidateAvailability(name)
      if (!(await isAvailable(p))) return
      due = await forCurrentAccount(p, due)

      for (const deletes of [false, true]) {
        const items = due.filter(e => (e.value == null) === deletes)
        const size = canBatch(p, deletes) ? FLUSH_BATCH : 1
        const batches = chunk(items, size)
        // Without a batch endpoint, a few single sends at once.
        const lanes = size === 1 ? WRITE_CONCURRENCY : 1
        for (const round of chunk(batches, lanes)) {
          const goOn = await Promise.all(round.map(batch => sendQueued(p, batch)))
          // The provider is unreachable or asking for less. The rest of the
          // queue would only fail the same way, one timeout after another.
          if (goOn.includes(false)) return
        }
      }
    }

    /** Drops writes queued for an account other than the one signed in now. */
    async function forCurrentAccount(p: CloudProvider, due: OutboxEntry[]): Promise<OutboxEntry[]> {
      if (p.getAccountId == null || due.every(e => e.accountId == null)) return due
      const current = await run(p, () => p.getAccountId!()).catch(() => null)
      // Cannot tell whose account this is, so the marked writes wait.
      if (current == null) return due.filter(e => e.accountId == null)
      rememberAccount(p.name, current)
      drop(due.filter(e => e.accountId != null && e.accountId !== current), 'accountChanged')
      return due.filter(e => e.accountId == null || e.accountId === current)
    }

    /** Resolves false when the provider should be left alone for the rest of this flush. */
    async function sendQueued(p: CloudProvider, batch: OutboxEntry[]): Promise<boolean> {
      const seen = new Map(batch.map(e => [e.key, writeCounts.get(e.key) ?? 0]))
      const epoch = accountEpoch
      let delivered: OutboxEntry[] = []
      let retryOneByOne: OutboxEntry[] = []

      // Under the pairs' locks, so a direct write to the same key cannot run
      // alongside this re-send - see `withKeys`. What is still queued is decided
      // once they are held: a direct write that got there first has dropped or
      // replaced its entry.
      //
      // A public write to the key that is still running may be storing a newer
      // value at another provider, and updates this entry only when it is done.
      // So it is waited for, and a key it has been started for again is left out.
      const keys = batch.map(e => e.key)
      await Promise.all(keys.flatMap(key => keyLocks.get(pairId(WHOLE_STORE, key)) ?? []))
      const goOn = await withKeys(p.name, keys, async () => {
        const live = stillQueued(batch).filter(e => !keyLocks.has(pairId(WHOLE_STORE, e.key)))
        if (live.length === 0) return true

        let whole: CloudSyncError | null = null
        let failed: Map<string, CloudSyncError> | null = null
        try {
          await send(p, live)
        }
        catch (e) {
          whole = normalizeError(e, p.name)
          failed = failuresOf(whole, p.name)
        }
        // Failed ones too: a lost response does not mean the value was not stored.
        bump(flushCounts, live.map(e => e.key))

        // One bad record can sink a batch for everybody. Sent one at a time, it
        // only fails itself. Pointless when the server was never reached.
        if (whole != null && failed == null && live.length > 1 && !neverArrived(whole)) {
          retryOneByOne = live
          return true
        }

        const errorOf = (e: OutboxEntry): CloudSyncError | undefined =>
          whole == null ? undefined : failed == null ? whole : failed.get(e.key)
        delivered = live.filter(e => errorOf(e) == null)
        drained += delivered.length
        for (const error of new Set(live.map(errorOf))) if (error != null) reportError(error)
        settleSent(live, errorOf)
        return whole == null || failed != null || !isBackPressure(whole)
      })

      await evictStaleCopies(p, delivered, seen, epoch)
      for (const entry of retryOneByOne) if (!(await sendQueued(p, [entry]))) return false
      return goOn
    }

    /**
     * A queued value too large for some provider still has an older copy there:
     * `setItem` leaves it until the value has a home. Now it has one.
     */
    async function evictStaleCopies(
      from: CloudProvider,
      delivered: OutboxEntry[],
      seen: Map<string, number>,
      epoch: number
    ): Promise<void> {
      for (const entry of delivered.filter(e => e.value != null))
        await withKeys(WHOLE_STORE, [entry.key], async () => {
          // Written again since: what is stored now is newer than this value.
          if ((writeCounts.get(entry.key) ?? 0) !== seen.get(entry.key)) return
          await evictElsewhere(from, [entry], epoch)
        })
    }

    /**
     * Applies the results of one send to the queue, in a single rewrite: storage
     * takes the whole queue each time, so one per entry would be quadratic.
     *
     * An entry changed while its request ran holds a newer value that has not
     * been sent, so it stays.
     */
    function settleSent(
      sent: OutboxEntry[],
      errorOf: (e: OutboxEntry) => CloudSyncError | undefined
    ): void {
      const changes = new Map<string, OutboxEntry | null>()
      const gone: DroppedWrite[] = []
      for (const entry of stillQueued(sent)) {
        const error = errorOf(entry)
        const next = error == null ? null : retryLater(entry, error)
        if (next != null && 'reason' in next) gone.push(next)
        changes.set(entryId(entry), next == null || 'reason' in next ? null : next)
      }
      rewrite(changes)
      for (const write of gone) {
        dropped.push(write)
        reportDropped(write.entry, write.reason, write.error)
      }
    }

    /** The entry to try again later, or why it is given up on. */
    function retryLater(entry: OutboxEntry, error: CloudSyncError): OutboxEntry | DroppedWrite {
      // A write only enters the queue for a retryable reason. If retrying it
      // now fails for one the user must act on - quota, signed out, a payload
      // the store will never accept - re-queueing turns it into a poison
      // entry that retries forever, never drains, and never surfaces.
      if (!isRetryable(error)) return { entry, reason: 'notRetryable', error }

      // Being offline says nothing about the write. Counting it used up every
      // attempt within half an hour and lost whatever was written on a flight.
      const offline = neverArrived(error)
      const attempts = offline ? entry.attempts : entry.attempts + 1
      if (attempts >= maxAttempts)
        return { entry: { ...entry, attempts, lastErrorCode: error.code }, reason: 'tooManyAttempts', error }

      // Exponential backoff, honouring a server-supplied retry hint when
      // there is one (CloudKit sends `retryAfter`, Drive `Retry-After`).
      // Clamped again here: a third-party provider can set any number.
      const backoff = clampRetryAfterMs(error.retryAfterMs)
        ?? (offline ? OFFLINE_RETRY_MS : Math.min(2 ** attempts * 1000, 5 * 60_000))
      return { ...entry, attempts, nextAttemptAt: Date.now() + backoff, lastErrorCode: error.code }
    }

    await Promise.all([...byProvider].map(([name, entries]) => drainProvider(name, entries)))
    return { drained, remaining: readOutbox().length, dropped }
  }

  /** The given entries that are still queued, unchanged. */
  function stillQueued(entries: OutboxEntry[]): OutboxEntry[] {
    if (entries.length === 0) return entries
    const current = new Map(readOutbox().map(e => [entryId(e), e]))
    return entries.filter((e) => {
      const now = current.get(entryId(e))
      return now != null && sameEntry(now, e)
    })
  }

  /** Replaces (or, for null, removes) queued entries by id, in one rewrite. */
  function rewrite(changes: Map<string, OutboxEntry | null>): void {
    if (changes.size === 0) return
    const next: OutboxEntry[] = []
    for (const entry of readOutbox()) {
      const change = changes.get(entryId(entry))
      if (change === undefined) next.push(entry)
      else if (change !== null) next.push(change)
    }
    writeOutbox(next)
  }

  return store
}

/** The queue holds at most one entry per provider and key. */
function entryId(e: OutboxEntry): string {
  return pairId(e.provider, e.key)
}

function pairId(provider: ProviderName, key: string): string {
  return `${provider}\u0000${key}`
}

/** The request never reached the server, so nothing can be read into the failure. */
function neverArrived(e: CloudSyncError): boolean {
  return e.code === ErrorCode.NETWORK_UNAVAILABLE
}

/** A failure of the connection or the account, not of the particular write. */
function isBackPressure(e: CloudSyncError): boolean {
  return isRetryable(e)
}

/**
 * The same queued write, not merely one for the same key: a newer write to the
 * key replaces the entry with a fresh `enqueuedAt` and value.
 */
function sameEntry(a: OutboxEntry, b: OutboxEntry): boolean {
  return a.provider === b.provider
    && a.key === b.key
    && a.enqueuedAt === b.enqueuedAt
    && a.value === b.value
}

function isOutboxEntry(e: unknown): e is OutboxEntry {
  if (e == null || typeof e !== 'object') return false
  const o = e as Record<string, unknown>
  return typeof o.key === 'string'
    && typeof o.provider === 'string'
    && (o.value === null || typeof o.value === 'string')
    && typeof o.attempts === 'number'
    && typeof o.nextAttemptAt === 'number'
    && typeof o.enqueuedAt === 'number'
}

function createMemoryOutboxStorage(): OutboxStorage {
  const map = new Map<string, string>()
  return {
    getString: (k: string) => map.get(k),
    set: (k: string, v: string) => { map.set(k, v) },
  }
}
