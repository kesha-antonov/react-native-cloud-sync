import { icloudKV } from './providers/icloudKV'
import { cloudKit, cloudKitDefaultZone } from './providers/cloudKit'
import { cloudKitEncrypted } from './providers/cloudKitEncrypted'
import { googleDrive } from './providers/googleDrive'
import { areOfOneSignIn, isNobodys } from './internal/accountViews'
import { READ_ROUNDS, readEach, writeEach } from './internal/batches'
import { byteLength, fitsWithin } from './internal/bytes'
import { chunk, createLimiter, mapLimit, WRITE_CONCURRENCY } from './internal/concurrency'
import { assertKey, assertValue, checkKey as findBrokenKeyRule, kindOf } from './internal/keys'
import { isRecent, withTimeout } from './internal/timeout'
import { createStoreUsers, PRESENT_USER, type StoreUser, type WithUsers } from './internal/storeUsers'
import { attachAutoFlush } from './internal/autoFlush'
import { guardStorage } from './internal/guardedStorage'
import { clampRetryAfterMs, MAX_RETRY_AFTER_MS, setOwn } from './internal/records'
import {
  batchError, type BatchFailure, cancelled, CloudSyncError, ErrorCode, isCancelled, isOvertaken, isRetryable,
  normalizeError,
} from './errors'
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
 *
 * One storage per store, or a prefix of its own for each: stores that share one
 * share their queue as well, for the providers they have in common.
 *
 * Neither method has to be reliable. While one throws, the queue lives in
 * memory, and `onError` hears of it.
 */
export interface OutboxStorage {
  getString: (key: string) => string | null | undefined
  set: (key: string, value: string) => void
}

const OUTBOX_KEY = 'rncs.outbox.v1'
/** The account each provider was last seen signed in to, for writes made while that cannot be asked. */
const ACCOUNTS_KEY = 'rncs.accounts.v1'
/** The accounts that were signed in at the same time, for the writes that do not get to every provider. */
const TOGETHER_KEY = 'rncs.together.v1'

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

/** A bare value as an item, for the providers and calls that report no more. */
function toItem(value: string | null | undefined): ItemWithMeta | null {
  return value == null ? null : { value }
}

/** Whether an entry stays out of `outboxStorage`. */
function isMemoryOnly(e: OutboxEntry): boolean {
  return e.sessionOnly === true || MEMORY_ONLY_OUTBOX_PROVIDERS.has(e.provider)
}

const DEFAULT_OUTBOX_MAX_ENTRIES = 1000
const DEFAULT_OUTBOX_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const DEFAULT_AVAILABILITY_TTL_MS = 3_000

/** How many queued writes a flush hands to a provider at a time. At the end they are taken off the queue. */
const FLUSH_BATCH = 100

/**
 * The same for a provider that takes a request for each of them. A hundred can
 * take half a minute there, and if the app is closed before the end, all of
 * them are sent again: an app never open for that long would send the first
 * ones over and over, and never get to the rest.
 */
const FLUSH_BATCH_PER_KEY = 8 * WRITE_CONCURRENCY

/** Keys copied per batch request by `migrate`. */
const MIGRATE_BATCH = 50

/** How long a queued write waits after an attempt that never reached the server. */
const OFFLINE_RETRY_MS = 5_000

/** How long a provider that is full gets no repairs, and is not sent a queued value it has turned down. */
const TURNED_DOWN_PAUSE_MS = 5 * 60_000

/**
 * After this long a write in the storage that is for none of this store's
 * providers counts as left behind, by a provider the app no longer uses.
 */
const ABANDONED_AFTER_MS = 30 * 24 * 60 * 60 * 1000

/** How long a flush waits for a write to the same key that is still running. */
const RUNNING_WRITE_WAIT_MS = 10_000

/** How long a provider may take to say who is signed in, where the app sets no `timeoutMs`. */
const ACCOUNT_LOOKUP_MS = 30_000

/** How many groups of accounts are remembered as signed in together. */
const MAX_TOGETHER = 20

/** What became of one key at one destination: stored, parked in the outbox, or refused. */
interface Outcome {
  status: 'done' | 'queued' | 'refused'
  error?: CloudSyncError
}

const DONE: Outcome = { status: 'done' }

/** Why a write is queued, and for how long the server has asked to wait before the next attempt. */
interface Reason {
  code: string
  waitMs?: number
}

/** Errors by key, or by {@link pairId}. */
type ErrorsBy = ReadonlyMap<string, CloudSyncError>

/** One key's share of a write. A null value is a delete. */
interface WriteItem {
  key: string
  value: string | null
}

/** Who is signed in when an operation of the store begins, and the providers kept to them. */
interface Session {
  /** The store's count of reported account switches at that moment. */
  readonly epoch: number
  /** How many of them each provider was concerned by. */
  readonly switches: ReadonlyMap<ProviderName, number>
  /**
   * The provider as the operation has to use it: for the account it had when
   * the operation began. See {@link CloudProvider.forCurrentAccount}.
   */
  readonly at: (name: ProviderName) => CloudProvider
  /**
   * Whether anybody was signed in to the provider at that same moment. Who has
   * come since need not be the one this is about, also where it is reported
   * that they are the last one's user again, so it stays signed out to the end.
   */
  readonly isThere: (name: ProviderName) => Promise<boolean>
  /** Those of which that is known by now. */
  readonly found: ReadonlySet<ProviderName>
  /**
   * The accounts on record at that moment. By the end of the operation it can be
   * somebody else. Completed once they can be read, see `openStorage`.
   */
  onRecord: Record<string, string>
  /** Those named since account changes are followed. Another map takes its place once a switch is reported. */
  readonly names: ReadonlyMap<ProviderName, string>
  /** The providers that had been found available by then. */
  readonly seen: ReadonlySet<ProviderName>
  /** Those that it uses as they were at that very moment. The others are as they were once it got to them. */
  readonly ahead: ReadonlySet<ProviderName>
  /** The providers that have been asked whose this is. Each settles with the answer, and never rejects. */
  readonly asked: Map<ProviderName, Promise<void>>
  /** What they have answered by now. */
  readonly accounts: Map<ProviderName, string>
  /** The providers that turned it away because of the account, and so cannot tell later whose it is. */
  readonly away: Set<ProviderName>
  /**
   * The provider and key pairs its writes have reached, or were queued for: with
   * the time of the entry then, and null once there is nothing to wait for.
   */
  readonly reached: Map<string, number | null>
  /** Queued writes that stay as they are until it is through, by id. */
  readonly held: Set<string>
  /** Queued writes it has made out of date, but has to leave there for now, by id. */
  readonly outdone: Map<string, Outdone>
  /** The user that a hook has made it for, see {@link StoreUser}. */
  readonly user?: StoreUser
}

/** Whose a queued write is. */
interface Owner {
  /** The account, where one was named. */
  id?: string
  /** Those that may be able to say later whose it is. Until then the `id` is only assumed. */
  from?: CloudProvider[]
}

interface Outdone {
  entry: OutboxEntry
  /** What is to take its place, if anything. */
  next?: { value: string | null; reason: Reason }
}

const BUILT_IN: Record<string, CloudProvider> = {
  icloudKV,
  cloudKit,
  cloudKitDefaultZone,
  cloudKitEncrypted,
  googleDrive,
}

/** Natively all of them go by the iCloud account of the device. */
const APPLE_PROVIDERS: ReadonlySet<ProviderName> = new Set([
  'icloudKV', 'cloudKit', 'cloudKitDefaultZone', 'cloudKitEncrypted',
])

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
  /**
   * Keys with nothing to copy: the source has no value, or the app has saved
   * another one elsewhere, while the migration ran or still in the queue.
   */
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
   *
   * It cannot see what only a provider has that is signed out. That stays, and
   * is back after the next sign-in. Nor does it touch what another user has
   * queued on this device.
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
  /**
   * Entries still waiting, for surfacing a "pending sync" indicator. Without
   * those that are known to be another user's.
   */
  pendingWrites: () => OutboxEntry[]
  /**
   * Abandons queued writes, optionally only those matching `filter`. Returns
   * how many were removed.
   *
   * The counterpart to `pendingWrites()`: a UI that can show a stuck write
   * should be able to let the user give up on it. It leaves out the same ones.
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

  /**
   * Releases the store's own provider subscriptions and stops auto-flush.
   *
   * Calls that are running go on to their end. The store can still be used, as
   * React does with an effect it has cleaned up and runs again: account changes
   * are then followed for as long as a call takes. Auto-flush stays off.
   */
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
  // A failure is told a moment later. The storage is used half way through a
  // change to the queue, and not a time to be called back by the app.
  const storage = guardStorage(
    options.outboxStorage ?? createMemoryOutboxStorage(),
    [OUTBOX_KEY, ACCOUNTS_KEY, TOGETHER_KEY],
    (e) => {
      void Promise.resolve().then(() => reportError(e))
    }
  )
  const createdAt = Date.now()
  const codec: ValueCodec | null = options.codec ?? null
  const validateKeys = options.validateKeys ?? true
  const timeoutMs = options.timeoutMs
  const availabilityTtlMs = options.availabilityTtlMs ?? DEFAULT_AVAILABILITY_TTL_MS
  const maxEntries = options.outboxMaxEntries ?? DEFAULT_OUTBOX_MAX_ENTRIES
  const maxAttempts = options.outboxMaxAttempts ?? Infinity
  const maxAgeMs = options.outboxMaxAgeMs ?? DEFAULT_OUTBOX_MAX_AGE_MS

  const tiering: TieringConfig | null
    = options.tiering === 'off'
      ? null
      : options.tiering === 'auto' || options.tiering == null
        ? DEFAULT_TIERING
        : options.tiering

  // ------------------------------------------------------------- providers

  function isRegistered(name: ProviderName): boolean {
    return (custom.get(name) ?? BUILT_IN[name]) != null
  }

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
   *
   * Another user is noticed at once where the provider gives a view of itself:
   * that has been given its token, and knows whose it is without a new question.
   * So is a sign-out. What is remembered can be from before it, and so can the
   * answer of a probe that was running already.
   */
  const availability = new Map<string, { at: number }>()
  /** The providers that somebody was signed in to when last asked, unless another user has turned up since. */
  const signedIn = new Set<ProviderName>()
  /** Probes in flight, so a burst of operations shares one instead of each starting its own. */
  const probes = new Map<string, Promise<boolean>>()

  async function isAvailable(p: CloudProvider): Promise<boolean> {
    const isThere = await wasAvailable(p)
    if (isThere && !(await isNobodys(p))) {
      signedIn.add(p.name)
      return true
    }
    if (isThere) invalidateAvailability(p.name)
    signedIn.delete(p.name)
    return false
  }

  function wasAvailable(p: CloudProvider, isAgain = false): Promise<boolean> {
    if (availabilityTtlMs <= 0) return probe(p)

    const cached = availability.get(p.name)
    if (cached != null && isRecent(cached.at, availabilityTtlMs)) {
      if (madeAt.has(p)) void confirmAccount(p, true)
      return Promise.resolve(true)
    }

    const running = probes.get(p.name)
    // A no from a probe that was running already may be from before a sign-in
    // that this operation comes after. Not the one from the next probe.
    const isCurrent = running == null || isAgain
    return (running ?? sharedProbe(p)).then(ok => (ok || isCurrent ? ok : wasAvailable(p, true)))
  }

  function sharedProbe(p: CloudProvider): Promise<boolean> {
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
      if (ok) {
        seenAvailable.add(p.name)
        // One that says nothing when another user signs in is asked every time.
        void confirmAccount(p, !reportsAccountChanges(p.name)).then(askTogether)
      }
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

  /**
   * Applies the configured per-operation timeout, if any.
   *
   * A provider gives an operation up when somebody has signed in meanwhile. One
   * that says nothing else about it is asked who that is right away, so that the
   * app hears of another user with the error, not with some later operation.
   */
  function run<T>(p: CloudProvider, op: () => Promise<T>): Promise<T> {
    const answer = timeoutMs == null ? op() : withTimeout(op(), timeoutMs, p.name)
    if (isAskedForAccount(p.name))
      void Promise.resolve(answer).catch((e: unknown) => {
        if (isOvertaken(e)) void confirmAccount(resolveProvider(p.name), true)
      })
    return answer
  }

  /** Every configured provider that is currently usable, in preference order. */
  async function allAvailable(session: Session): Promise<CloudProvider[]> {
    const usable = await Promise.all(options.providers.map(session.isThere))
    return options.providers.filter((_, i) => usable[i]).map(session.at)
  }

  /** First configured+available provider, in the caller's preference order. */
  async function primary(session: Session): Promise<CloudProvider> {
    for (const name of options.providers) if (await session.isThere(name)) return session.at(name)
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
    return codec == null ? value : coded('encode', key, await codec.encode(value, key))
  }

  async function decode(key: string, value: string): Promise<string> {
    return codec == null ? value : coded('decode', key, await codec.decode(value, key))
  }

  /**
   * What the app's codec gave, if it is a string. No value would delete what is
   * stored on the way out, and read as "no such key" on the way in.
   */
  function coded(direction: 'encode' | 'decode', key: string, value: unknown): string {
    if (typeof value === 'string') return value
    throw new CloudSyncError(
      ErrorCode.UNKNOWN,
      `[RNCloudSync] codec.${direction} must give a string, but gave ${kindOf(value)} for ${JSON.stringify(key)}.`
    )
  }

  // ---------------------------------------------------------------- outbox

  /**
   * How often a value has left the place where reads would find it, by key: a
   * copy that is removed since another provider has the value now, or a value
   * that is no longer queued. A read under way at that time can have asked the
   * one place before the value got there, and the other after it was gone. It
   * has found nothing then, although the key was there all along, or a copy that
   * was out of date before. So it looks again.
   */
  const moves = new Map<string, number>()

  /** Queued writes that must not reach durable storage - see {@link MEMORY_ONLY_OUTBOX_PROVIDERS}. */
  let volatileOutbox: OutboxEntry[] = []

  interface Claim {
    enqueuedAt: number
    /** Providers as the write had them, which may be able to tell later whose it is. */
    from: CloudProvider[]
    /** The operation that made it. Its other providers may know when those cannot tell any more. */
    session: Session
    /** The account that was on record when the write was made, or that it is assumed to be for. */
    before: string | undefined
    /** The last account lookup up to then, see {@link nextQuestion}. */
    question: number
    /** What it has taken the place of, and may have been another user's. */
    replaced: Queued[]
    /** Whose it has turned out to be, null for nobody's. For those who had looked at the queue before that. */
    owner?: string | null
  }

  /** A queued write, and how it is to be found out whose it is, as both were at one moment. */
  interface Queued {
    entry: OutboxEntry
    claim?: Claim
  }

  /** For the writes this run queued before anybody could tell whose they are, by entry. */
  const claims = new Map<string, Claim>()

  /**
   * The sessions in which this run queued values that are too large for some
   * provider, by entry. They can tell whose older copies are to go once such a
   * value is stored, see {@link hasOlderCopy}.
   */
  const origins = new Map<string, { enqueuedAt: number; session: Session }>()

  function originOf(e: OutboxEntry): Session | undefined {
    const origin = origins.get(entryId(e))
    return origin?.enqueuedAt === e.enqueuedAt ? origin.session : undefined
  }

  /** The claim of an entry that nobody has settled yet. */
  function claimOf(e: OutboxEntry): Claim | undefined {
    const claim = claims.get(entryId(e))
    return claim?.enqueuedAt === e.enqueuedAt ? claim : undefined
  }

  function withClaims(entries: OutboxEntry[]): Queued[] {
    return entries.map(entry => ({ entry, claim: claimOf(entry) }))
  }

  /**
   * What a write that takes the place of these entries has to answer for, see
   * {@link reportReplaced}. One for a provider that names nobody is of whoever
   * was there, which counts only if the new one may be somebody else's.
   */
  function replacedWith(entries: OutboxEntry[], isAnyones = false): Queued[] {
    return entries.flatMap((entry) => {
      const claim = claimOf(entry)
      if (claim != null) return [...claim.replaced, { entry, claim: { ...claim, replaced: [] } }]
      return entry.accountId != null || (isAnyones && isNameless(entry.provider)) ? [{ entry }] : []
    })
  }

  /** Leaves out what the user of this session has made, as far as the sign-ins tell. */
  async function ofOthers(replaced: Queued[], session: Session): Promise<Queued[]> {
    const isSame = await Promise.all(replaced.map(async ({ entry, claim }) =>
      claim != null && await isOfUser(session, claim, entry.provider)))
    return replaced.filter((_, i) => !isSame[i])
  }

  /**
   * Whether a write was surely made by the user of this session: in the same
   * sign-in to its provider, or to another one if it has not got there. Several
   * people may share that other account, so it has to be the same everywhere then.
   */
  async function isOfUser(session: Session, claim: Claim, provider: ProviderName): Promise<boolean> {
    const then = claim.session
    const isSameAt = async (name: ProviderName): Promise<boolean> => {
      if (!session.ahead.has(name) && !session.asked.has(name)) return false
      // Where a switch is reported, there has been none.
      return reportsAccountChanges(name) || await areOfOneSignIn(then.at(name), session.at(name)) === true
    }
    const areSame = async (names: ProviderName[]): Promise<ProviderName[]> => {
      const isSame = await Promise.all(names.map(isSameAt))
      return names.filter((_, i) => isSame[i])
    }
    const same = await areSame(claim.from.map(({ name }) => name))
    if (same.length === 0 || same.includes(provider) || !areSeveral()) return same.length > 0

    const thereAt = ({ asked, away }: Session): ProviderName[] =>
      [...asked.keys()].filter(name => name !== provider && !away.has(name)).sort()
    const there = thereAt(then)
    return there.join() === thereAt(session).join() && (await areSame(there)).length === there.length
  }

  /**
   * Tells the app of the writes that were given up because this user wrote to
   * the same keys, and that were somebody else's, or may have been. All of them,
   * where nobody can say whose the newer ones are.
   */
  async function reportReplaced(replaced: Queued[], by: string | undefined): Promise<void> {
    for (const { entry, claim } of replaced) {
      if (isNameless(entry.provider)) {
        const isOurs = claim == null ? by === UNNAMED : entry.value == null || await isOfOnlyOne(claim)
        if (isOurs !== true) reportDropped(entry, 'accountChanged')
        continue
      }
      const owner = claim == null ? undefined : await ownerOf(claim, entry.provider, by)
      const accountId = owner ?? entry.accountId
      const isOurs = accountId == null ? claim != null && isGuess(claim, entry.provider) : accountId === by
      if (!isOurs) reportDropped({ ...entry, accountId }, 'accountChanged')
    }
  }

  /**
   * {@link reportReplaced} for a write of this session, once it is known whose
   * it is, unless that is `known`. A provider that names nobody has only one
   * user as long as it does not report another one: {@link UNNAMED}.
   */
  async function reportOthers(replaced: Queued[], session: Session, known?: string): Promise<void> {
    if (replaced.length === 0) return
    const others = await ofOthers(replaced, session)
    await identified(session)
    for (const one of others) {
      const { provider } = one.entry
      const by = isNameless(provider)
        ? UNNAMED
        : known ?? accountIn(session, provider) ?? await askedAgain(provider, session)
      await reportReplaced([one], by ?? undefined)
    }
  }

  /**
   * Who the user of a session is, for a provider that could not be reached when
   * it was asked, but may be by now. Undefined where it still cannot be. Null
   * where it does not say, or only knows who is there now: without a view of its
   * own that may be somebody else, unless it would have reported them.
   */
  async function askedAgain(provider: ProviderName, session: Session): Promise<string | null | undefined> {
    const p = session.at(provider)
    const canTell = (): boolean =>
      (reportsAccountChanges(provider) ? !isOver(session, provider) : p !== resolveProvider(provider))
    if (p.getAccountId == null || !canTell()) return null
    const id = await accountOf(p)
    if (id === undefined) return undefined
    return canTell() ? named(id) ?? null : null
  }

  /** Takes out entries that a write of this session has made out of date. */
  function forget(entries: OutboxEntry[], session: Session): void {
    const replaced = replacedWith(entries)
    rewrite(new Map(entries.map(e => [entryId(e), null])))
    void reportOthers(replaced, session)
  }

  /**
   * Whether only other providers may be able to say whose an entry is. The
   * account it names, if any, is a guess until then, and it is neither sent nor
   * read. Without one, it is a removal that is queued just in case.
   */
  function isAssumed(e: OutboxEntry): boolean {
    const claim = claimOf(e)
    return claim != null && isGuess(claim, e.provider)
  }

  function isGuess({ from }: Claim, provider: ProviderName): boolean {
    return from.every(({ name }) => name !== provider)
  }

  /** What is queued for the providers of this store. */
  function readOutbox(): OutboxEntry[] {
    return [...readDurableOutbox().own, ...volatileOutbox]
  }

  /** Whether there can be something queued. With the outbox switched off, that is what an earlier run has left. */
  function hasQueue(): boolean {
    return useOutbox || readOutbox().length > 0
  }

  /**
   * The queue as it is stored. `others` is what is in there for providers this
   * store does not use: writes of another store over the same storage, or for a
   * provider the app has given up. Not this one's to send, update or drop.
   */
  interface DurableOutbox {
    own: OutboxEntry[]
    others: OutboxEntry[]
  }

  /** The last blob read or written. Every write looks at the queue, and it rarely changes. */
  let lastOutbox: DurableOutbox & { raw: string | null } = { raw: null, own: [], others: [] }

  function readDurableOutbox(): DurableOutbox {
    const raw = storage.get(OUTBOX_KEY)
    if (lastOutbox.raw !== raw) {
      const entries = parseOutbox(raw).filter(isOutboxEntry)
      lastOutbox = {
        raw,
        own: entries.filter(e => isOwn(e) && !isMemoryOnly(e)),
        others: entries.filter(e => !isOwn(e)),
      }
    }
    return lastOutbox
  }

  function isOwn(e: OutboxEntry): boolean {
    return options.providers.includes(e.provider)
  }

  function writeOutbox(entries: OutboxEntry[]): void {
    const left = new Map(entries.map(e => [entryId(e), e]))
    for (const notes of [claims, origins])
      for (const [id, { enqueuedAt }] of notes) if (left.get(id)?.enqueuedAt !== enqueuedAt) notes.delete(id)
    const stays = (e: OutboxEntry): boolean => {
      const now = left.get(entryId(e))
      return now != null && sameEntry(now, e)
    }
    bump(moves, readOutbox().filter(e => e.value != null && !stays(e)).map(e => e.key))
    volatileOutbox = entries.filter(isMemoryOnly)
    const own = entries.filter(e => !isMemoryOnly(e))
    const { others } = readDurableOutbox()
    const raw = JSON.stringify([...others, ...own])
    storage.set(OUTBOX_KEY, raw)
    lastOutbox = { raw, own, others }
  }

  if (storage.open()) tidyOutbox()

  /**
   * What this run has written while it could not read what an earlier one had
   * queued, all of which is older: the last session that wrote to a key, the
   * last whose write got to a provider or waits for it there, by pair, and the
   * last that cleared the store. `removals` are those for a provider nobody was
   * signed in to, as long as it is not known whether anybody ever was.
   */
  const unseen: {
    byKey: Map<string, Session>
    byPair: Map<string, Session>
    clearedBy?: Session
    removals: Map<string, { name: ProviderName; key: string; session: Session; code: string }>
  } = { byKey: new Map(), byPair: new Map(), removals: new Map() }

  /**
   * Reads what an earlier run has left, if the storage could not be read when
   * this one began: the phone was locked, for example. This run had to go on
   * without it, so what it has written since goes on top.
   *
   * An earlier write to a key that has got to its provider anew gives way. One
   * to a key that was only written elsewhere becomes a removal: what is stored
   * there is out of date. Another user's stays, and where nobody can tell whose
   * it is, or somebody else has turned up since, it is given up.
   */
  function openStorage(): void {
    if (storage.isOpen()) return
    const mine = readOutbox()
    const accounts = readAccounts()
    const together = readTogether()
    if (!storage.open()) return

    volatileOutbox = []
    tidyOutbox()
    const before = readAccounts()
    storage.set(ACCOUNTS_KEY, JSON.stringify({ ...before, ...accounts }))
    storage.set(TOGETHER_KEY, JSON.stringify([...together, ...readTogether()].slice(0, MAX_TOGETHER)))
    const { byKey, byPair, clearedBy } = unseen
    const removals = [...unseen.removals.values()]
    for (const session of [...byKey.values(), ...byPair.values(), ...removals.map(r => r.session)])
      session.onRecord = { ...before, ...session.onRecord }

    const hasNewUser = ({ provider: name }: OutboxEntry): boolean =>
      switchesOf(name) > 0 || switchNoticedAt > -Infinity
      || (before[name] != null && accounts[name] != null && before[name] !== accounts[name])
    const lost: OutboxEntry[] = []
    const next: OutboxEntry[] = []
    for (const e of readOutbox()) {
      const writer = byPair.get(entryId(e))
      if (writer != null) {
        void reportOthers(replacedWith([e]), writer)
        continue
      }
      const session = byKey.get(e.key) ?? clearedBy
      const isTheirs = session == null ? false : isOf(e, ownerAt(e.provider, session))
      if (e.accountId == null && hasNewUser(e)) lost.push(e)
      else if (e.value == null || isTheirs === false) next.push(e)
      else if (isTheirs == null) lost.push(e)
      else next.push({ ...e, value: null, attempts: 0, nextAttemptAt: Date.now() })
    }
    writeOutbox([...next, ...lost, ...mine])
    drop(lost, 'accountChanged')
    for (const { name, key, session, code } of removals)
      if (before[name] != null) fileRemovals(name, [key], session, code)
    for (const notes of [byKey, byPair, unseen.removals]) notes.clear()
    unseen.clearedBy = undefined
  }

  /** Notes that a write has got to the provider, or since when it waits for it in the queue. */
  function noteReached(keys: string[], provider: ProviderName, session: Session, since: number | null): void {
    for (const id of keys.map(key => pairId(provider, key))) {
      session.reached.set(id, since)
      if (storage.isOpen()) continue
      unseen.byPair.set(id, session)
      unseen.removals.delete(id)
    }
  }

  /**
   * Puts in order what an earlier run left, before anything else looks at it.
   *
   * Entries that make no sense go: they could be sent for ever, or never. None
   * may be dated after this run began. The clock was ahead then, and a removal
   * would count as this run's own, for whoever is signed in now. Those of
   * another store may, up to now: it can have queued them since, and goes by
   * their date.
   *
   * An earlier version of this package persisted the entries that are to stay
   * in memory like any other. They move there, so that the plaintext it left on
   * the disk does not outlive this run.
   */
  function tidyOutbox(): void {
    const found = parseOutbox(storage.get(OUTBOX_KEY))
    if (found.length === 0) return
    const valid = found.filter(isOutboxEntry)
    const isDatedRight = (e: OutboxEntry): boolean =>
      e.enqueuedAt < createdAt || (!isOwn(e) && e.enqueuedAt <= Date.now())
    const entries = valid.map(e => (isDatedRight(e) ? e : { ...e, enqueuedAt: createdAt - 1 }))
    const oldest = createdAt - Math.max(maxAgeMs, ABANDONED_AFTER_MS)
    const abandoned = entries.filter(e => !isOwn(e) && e.enqueuedAt < oldest)
    volatileOutbox = entries.filter(e => isOwn(e) && isMemoryOnly(e))

    const left = entries.filter(e => !abandoned.includes(e) && !volatileOutbox.includes(e))
    if (left.length < found.length || entries.some((e, i) => e !== valid[i]))
      storage.set(OUTBOX_KEY, JSON.stringify(left))
    if (abandoned.length > 0)
      void Promise.resolve().then(() => {
        for (const entry of abandoned) reportDropped(entry, 'expired')
      })
  }

  /** What is dropped while a flush runs, for its result. */
  let droppedInFlush: DroppedWrite[] | null = null

  /** Gives up those of these queued writes that are still in the queue. Without a `reason` the app is not told. */
  function drop(entries: OutboxEntry[], reason?: DropReason, error?: CloudSyncError): void {
    const live = stillQueued(entries)
    const replaced = live.flatMap(e => claimOf(e)?.replaced ?? [])
    rewrite(new Map(live.map(e => [entryId(e), null])))
    if (reason != null) for (const entry of live) reportDropped(entry, reason, error)
    void reportReplaced(replaced, undefined)
  }

  function reportDropped(entry: OutboxEntry, reason: DropReason, error?: CloudSyncError): void {
    droppedInFlush?.push({ entry, reason, error })
    if (options.onDropped != null) notify(() => options.onDropped!({ entry, reason, error }))
  }

  /**
   * Queues writes for one provider, replacing whatever it had queued for those
   * keys. If its user has gone since, as was reported, they go the way of what
   * was queued for them before: the app hears that they are dropped.
   */
  function enqueue(
    items: WriteItem[],
    provider: ProviderName,
    session: Session,
    reasonOf: (key: string) => Reason,
    { owner, sessionOnly = false }: { owner?: Owner; sessionOnly?: boolean } = {}
  ): void {
    if (!useOutbox || items.length === 0) return
    const { id: accountId, from } = owner ?? ownerIn(session, provider)
    const now = Date.now()
    const entryOf = ({ key, value }: WriteItem): OutboxEntry => {
      const { code, waitMs = 0 } = reasonOf(key)
      return {
        key,
        value,
        provider,
        attempts: 0,
        nextAttemptAt: now + waitMs,
        enqueuedAt: now,
        lastErrorCode: code,
        ...(accountId == null ? {} : { accountId }),
        ...(sessionOnly ? { sessionOnly } : {}),
      }
    }
    if (from == null && isOver(session, provider)) {
      for (const item of items) reportDropped(entryOf(item), 'accountChanged')
      return
    }

    const keys = new Set(items.map(i => i.key))
    const entries: OutboxEntry[] = []
    const replaced = new Map<string, Queued[]>()
    /** The removals that values take the place of, unless they concern another user's copy. */
    const removals = new Set<string>()
    for (const e of readOutbox())
      if (e.provider !== provider || !keys.has(e.key)) {
        entries.push(e)
      }
      else {
        replaced.set(e.key, replacedWith([e]))
        if (standsForRemoval(e) && e.accountId === accountId && e.sessionOnly !== true) removals.add(e.key)
      }

    for (const item of items)
      entries.push({
        ...entryOf(item),
        ...(item.value != null && removals.has(item.key) ? { afterRemoval: true } : {}),
      })

    // An unbounded queue is a slow leak: every enqueue rewrites the whole blob,
    // so a long offline stretch degrades the write path itself. Drop the oldest
    // and say so, rather than growing without limit or failing silently.
    const evicted = entries.splice(0, Math.max(0, entries.length - maxEntries))
    const evictedBefore = evicted.flatMap(e => claimOf(e)?.replaced ?? [])
    for (const { key } of items) claims.delete(pairId(provider, key))
    writeOutbox(entries)
    noteReached(items.map(i => i.key), provider, session, now)
    for (const item of items) if (isLarge(item)) origins.set(pairId(provider, item.key), { enqueuedAt: now, session })
    if (from == null) {
      void reportOthers([...replaced.values()].flat(), session, accountId)
    }
    else {
      const isOwn = from.some(({ name }) => name === provider)
      const before = accountId ?? (isOwn ? session.onRecord[provider] : undefined)
      for (const { key } of items)
        claim({ provider, key }, { enqueuedAt: now, from, before, session }, replaced.get(key) ?? [])
    }
    for (const entry of evicted) reportDropped(entry, 'queueFull')
    void reportReplaced(evictedBefore, undefined)
  }

  /** Notes how it is to be found out whose an entry is, and what it has taken the place of. */
  function claim(
    { provider, key }: Pick<OutboxEntry, 'provider' | 'key'>,
    how: Pick<Claim, 'enqueuedAt' | 'from' | 'before' | 'session'>,
    replaced: Queued[]
  ): void {
    const mine: Claim = { ...how, question: questions, replaced }
    claims.set(pairId(provider, key), mine)
    // Or it would grow with every write to the key while the user is offline.
    if (replaced.some(r => r.claim != null))
      void ofOthers(replaced, how.session).then((others) => {
        mine.replaced = others
      })
  }

  /**
   * Whose a write of this session is, as far as that is known. Offline a
   * provider often cannot tell, so the write carries the account named earlier
   * in this run where the provider would have reported another one since.
   *
   * Not the one on record from an earlier run, nor the one an unreporting
   * provider named: somebody else may have signed in meanwhile. A write that
   * names nobody is settled when the provider says who is there.
   */
  function accountIn({ accounts, names }: Session, provider: ProviderName): string | undefined {
    return accounts.get(provider) ?? (reportsAccountChanges(provider) ? names.get(provider) : undefined)
  }

  /** Whose a write of this session is that has got to the provider. */
  function ownerIn(session: Session, provider: ProviderName): Owner {
    const id = accountIn(session, provider)
    if (id != null) return { id }
    // Only a view of the provider can be asked later: it answers for the user it was made for.
    const from = session.at(provider)
    const canTell = from.getAccountId != null && from !== resolveProvider(provider) && !isOver(session, provider)
    return canTell ? { from: [from] } : {}
  }

  /**
   * Queues removals for the providers that are signed out right now.
   *
   * Such a provider may still hold the key, and reads would bring it back once
   * it is signed in again. Only where it is known to have been in use, or the
   * queue would fill up with removals for a provider this device never has, and
   * only where they cannot reach another user's data, see {@link ownerAt}. Those
   * without an account wait until the app restarts at most, and where the
   * provider names nobody, until another user is noticed.
   */
  async function queueRemovals(
    present: CloudProvider[],
    session: Session,
    keysFor: (provider: ProviderName) => string[]
  ): Promise<void> {
    for (const name of options.providers)
      if (!present.some(p => p.name === name))
        await queueRemovalsAt(name, keysFor(name), session, ErrorCode.NOT_SIGNED_IN)
  }

  /** {@link queueRemovals} for one provider. `code` is why the removal could not be sent. */
  async function queueRemovalsAt(name: ProviderName, keys: string[], session: Session, code: string): Promise<void> {
    if (!useOutbox || keys.length === 0) return
    // Never in use, so there is nobody to wait for.
    if (readAccounts()[name] == null && !wasInUse(name, session)) {
      if (!storage.isOpen())
        for (const key of keys) unseen.removals.set(pairId(name, key), { name, key, session, code })
      return
    }
    await askAround(session)
    fileRemovals(name, keys, session, code)
  }

  /** {@link queueRemovalsAt}, once those that were asked whose this is have answered. */
  function fileRemovals(name: ProviderName, keys: string[], session: Session, code: string): void {
    const owner = ownerAt(name, session)
    if (owner == null) return
    const p = resolveProvider(name)
    // What this user has queued there already was brought up to date by
    // `supersede`. While that is only assumed, it may be another one's.
    const isDone = (e: OutboxEntry): boolean =>
      e.provider === name && owner.from == null && isOf(e, owner) === true
    const known = new Set(readOutbox().filter(isDone).map(e => e.key))
    const items = keys
      .filter(key => !known.has(key) && accepts(p, key))
      .map(key => ({ key, value: null }))
    enqueue(items, name, session, () => ({ code }), { owner, sessionOnly: owner.id == null })
  }

  /**
   * Queues the removals a provider has just turned away because of the account:
   * a token that expired, a sign-out its `isAvailable` had not noticed yet.
   *
   * It is signed out in all but name, and its copy would come back the same
   * way. Only called for keys another provider has removed, or is to: a removal
   * that goes nowhere is rejected, not queued.
   */
  async function queueTurnedAway(
    target: CloudProvider,
    keys: string[],
    outcomes: Outcome[],
    session: Session,
    isAway = isSignedOut
  ): Promise<void> {
    const codes = new Map<string, string[]>()
    keys.forEach((key, i) => {
      const { status, error } = outcomes[i]
      if (status !== 'refused' || error == null || !isAway(error)) return
      codes.set(error.code, [...codes.get(error.code) ?? [], key])
    })
    for (const [code, away] of codes) await queueRemovalsAt(target.name, away, session, code)
  }

  /**
   * What is still queued for the provider, by key, as far as a read with `p`
   * has to go by it. The provider's own copy of such a key is out of date, or
   * about to be removed.
   */
  async function queuedFor(p: CloudProvider, keys?: string[]): Promise<Map<string, OutboxEntry>> {
    const wanted = keys == null ? null : new Set(keys)
    const queued = readOutbox().filter(e => e.provider === p.name && (wanted == null || wanted.has(e.key)))
    return byKey(await ofThisUser(p, withClaims(queued)))
  }

  function byKey(entries: OutboxEntry[]): Map<string, OutboxEntry> {
    return new Map(entries.map(e => [e.key, e]))
  }

  /**
   * Those of these queued writes that are the present user's. Somebody else may
   * be signed in by now, who must neither see the value nor miss a key of their
   * own. So the provider is asked who is there, unless the writes name nobody,
   * and this run made them and would have heard of a switch since.
   *
   * That takes a while. They are taken as they were found, but go by what is
   * known of them in the end. By then one can have been sent or replaced, and
   * one that was only assumed to be somebody's have turned out to be another's.
   */
  async function ofThisUser(p: CloudProvider, queued: Queued[]): Promise<OutboxEntry[]> {
    if (queued.length === 0) return []
    if (isNameless(p.name)) await settleUnnamed(queued)
    const hearsOfSwitches = p.getAccountId == null || reportsAccountChanges(p.name)
    const isFollowed = (e: OutboxEntry): boolean => hearsOfSwitches && e.enqueuedAt >= followedSince
    const isAsked = p.getAccountId != null && queued.some(({ entry: e }) => e.accountId != null || !isFollowed(e))
    const current = isAsked ? await sharedLookup(p) : null
    if (current != null) await settleClaims(queued, current, { isOfNow: claim => isOfUserAt(p, claim) })

    const last = seenAccounts.get(p.name)
    const belongs = (e: OutboxEntry, owner: string | undefined): boolean => {
      if (current != null) return owner == null ? isFollowed(e) : owner === current
      // Nobody to go by but the one named last, and that only where a switch
      // since would have been reported.
      return isFollowed(e) ? owner == null || last == null || owner === last : owner == null && wasNeverNamed(p.name)
    }
    const now = asOfNow(p)
    const isOurs = async ({ entry, claim }: Queued): Promise<boolean> => {
      if (claim == null) return belongs(entry, entry.accountId)
      if (claim.owner !== undefined) return claim.owner != null && belongs(entry, claim.owner)
      return !isGuess(claim, p.name) && (await isOfSignIn(claim, now) ?? belongs(entry, undefined))
    }
    // One that named nobody may do so by now, or have been replaced.
    const live = byKey(readOutbox().filter(e => e.provider === p.name))
    const found = queued.map(({ entry, claim }): Queued => {
      const open = claim == null && entry.accountId == null ? live.get(entry.key) : undefined
      return open == null ? { entry, claim } : { entry: open, claim: claimOf(open) }
    })
    const areOurs = await Promise.all(found.map(isOurs))
    return found.filter((_, i) => areOurs[i]).map(({ entry }) => entry)
  }

  /** The provider, kept to whoever is signed in at this moment, unless it is kept to somebody already. */
  function asOfNow(p: CloudProvider): CloudProvider {
    if (madeAt.has(p)) return p
    try {
      return p.forCurrentAccount?.() ?? p
    }
    catch (e) {
      throw normalizeError(e, p.name)
    }
  }

  /** Whether a write was queued in the sign-in to the provider that `p` is of. Undefined when nobody can tell. */
  async function isOfSignIn({ from }: Claim, p: CloudProvider): Promise<boolean | undefined> {
    const then = from.find(({ name }) => name === p.name)
    return then == null ? undefined : await areOfOneSignIn(then, p)
  }

  /** Whether a write to the provider was surely made by who is there now, see {@link isOfUser}. */
  async function isOfUserAt(p: CloudProvider, claim: Claim): Promise<boolean> {
    return !isGuess(claim, p.name) && (reportsAccountChanges(p.name) || await isOfSignIn(claim, p) === true)
  }

  /**
   * Whether a provider has never named anybody, be it that it cannot, or that it
   * has always answered that it can't tell. A flush sends what was queued for it
   * without an account to whoever is there. Had anybody been named since, it
   * would have been settled then.
   */
  function wasNeverNamed(name: ProviderName): boolean {
    const onRecord = readAccounts()[name] ?? NEVER_NAMED
    return !namesAccounts(name) || (!seenAccounts.has(name) && onRecord === NEVER_NAMED)
  }

  /**
   * Whether all there is to go by at a provider is that it would have reported
   * another user. One that reports none is asked, and tells users apart itself.
   */
  function isNameless(name: ProviderName): boolean {
    return wasNeverNamed(name) && !isAskedForAccount(name)
  }

  /**
   * Forgets any queued write for these keys at this provider.
   *
   * Called after a *successful* direct write, and this is not an optimisation.
   * Without it: an offline `setItem(k, v1)` queues v1, a later online
   * `setItem(k, v2)` succeeds directly, and the next flush writes v1 back over
   * v2. The queue has to be invalidated by the newer write that superseded it.
   *
   * One that is to stay for now is left to the end of the `session`.
   */
  function dequeue(keys: string[], provider: ProviderName, session: Session): void {
    if (keys.length === 0) return
    const done = new Set(keys)
    const outdated = readOutbox().filter(e => done.has(e.key) && e.provider === provider)
    const left = outdated.filter(e => staysForNow(e, session))
    for (const entry of left) session.outdone.set(entryId(entry), { entry })
    forget(outdated.filter(e => !left.includes(e)), session)
  }

  /**
   * Whether a queued value has to stay for now, although it is out of date.
   *
   * Reads leave out the older copies at providers it is too large for because of
   * it. So it stays until the write that replaces it has reached those too. If
   * the app is killed before that, the queue has everything as it was before the
   * write. Without the value, the copy from before that one would be back.
   *
   * `next` is what takes its place, and may be too large there itself.
   */
  function hidesOlderCopies(e: OutboxEntry, { reached }: Session, next: string | null = null): boolean {
    return options.providers.some(name =>
      outgrows(e.value, name) && !outgrows(next, name) && !reached.has(pairId(name, e.key)))
  }

  function staysForNow(e: OutboxEntry, session: Session, next?: string | null): boolean {
    return session.held.has(entryId(e)) || hidesOlderCopies(e, session, next)
  }

  /** Brings the queue up to date with how a write has gone at one provider. */
  function noteOutcomes(items: WriteItem[], provider: ProviderName, outcomes: Outcome[], session: Session): void {
    const having = (status: Outcome['status']): WriteItem[] => items.filter((_, i) => outcomes[i].status === status)
    const done = having('done')
    const failed = having('queued')
    noteReached([...done, ...failed].map(i => i.key), provider, session, null)
    // This write supersedes anything queued for the same destination.
    dequeue(done.map(i => i.key), provider, session)
    if (failed.length === 0) return

    const reasons = new Map(items.map(({ key }, i) => [key, reasonFor(outcomes[i].error)]))
    const queued = new Map(readOutbox().filter(e => e.provider === provider).map(e => [e.key, e]))
    const now: WriteItem[] = []
    for (const item of failed) {
      const { key, value } = item
      const entry = queued.get(key)
      if (entry != null && staysForNow(entry, session, value))
        session.outdone.set(entryId(entry), { entry, next: { value, reason: reasons.get(key)! } })
      else now.push(item)
    }
    enqueue(now, provider, session, key => reasons.get(key)!)
  }

  /** Does what the write has put off for these keys, now that it is through with them. */
  function settleOutdone(keys: string[], session: Session): void {
    if (session.outdone.size === 0) return
    const through = new Set(keys)
    const outdone = [...session.outdone.values()].filter(({ entry }) => through.has(entry.key))
    for (const { entry } of outdone) session.outdone.delete(entryId(entry))
    forget(stillQueued(outdone.filter(o => o.next == null).map(o => o.entry)), session)

    for (const name of options.providers) {
      const items: WriteItem[] = []
      const reasons = new Map<string, Reason>()
      for (const { entry, next } of outdone) {
        if (next == null || entry.provider !== name) continue
        items.push({ key: entry.key, value: next.value })
        reasons.set(entry.key, next.reason)
      }
      enqueue(items, name, session, key => reasons.get(key)!)
    }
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
   * A queued delete does so in `mirror` only. In `failover` the value is where
   * it went and nowhere else. A copy that was to go still is: updated once, it
   * would be out of date with the next write.
   *
   * Where the value does not fit, the entry becomes a delete, but only once the
   * value is stored somewhere. While it is merely queued itself, the older copy
   * may be the only one there is, so the entry is just forgotten;
   * `evictStaleCopies` removes that copy when the value is delivered. Unless
   * the user had removed that copy: then it is still to go.
   *
   * All this is for one user, and another one's entry stays as it is. Where
   * nobody can tell which it is, a queued value is given up: were it the same
   * user's after all, it would be older data on top.
   */
  async function supersede(
    items: WriteItem[],
    stored: ReadonlySet<string>,
    handled: (provider: ProviderName, key: string) => boolean,
    session: Session
  ): Promise<void> {
    if (!storage.isOpen()) for (const { key } of items) unseen.byKey.set(key, session)
    const newer = new Map(items.map(i => [i.key, i.value]))
    const fitsAt = (name: ProviderName, value: string | null): boolean => {
      const limit = limitForName(name)
      return value == null || limit == null || fitsWithin(value, limit)
    }
    const isOutdated = ({ provider, key, value: queued }: OutboxEntry): boolean => {
      const value = newer.get(key)
      if (value === undefined || (fitsAt(provider, value) && handled(provider, key))) return false
      const staysDeleted = queued == null && value != null && writeMode === 'failover'
      return !staysDeleted
    }
    // Who is signed in where a value is too large that waits for another provider now.
    const open = items.filter(i => !stored.has(i.key))
    await askThere(options.providers.filter(name => open.some(i => outgrows(i.value, name))), session)
    const outdated = readOutbox().filter(isOutdated)
    if (outdated.length === 0) return
    const ofSameSignIn = await identifyOwners(outdated, session)

    const now = Date.now()
    let changed = false
    const lost: OutboxEntry[] = []
    /** Those given up without anything in their place that could tell later whose they were. */
    const given: Queued[] = []
    const settled: [Queued[], string | undefined][] = []
    const next: OutboxEntry[] = []
    for (const entry of readOutbox()) {
      const owner = isOutdated(entry) ? ownerAt(entry.provider, session) : null
      const own = claimOf(entry)
      const isSameSignIn = own != null && ofSameSignIn.has(own)
      const isTheirs = isOutdated(entry) && (isSameSignIn || isOf(entry, owner))
      if (isTheirs !== true) {
        (isTheirs == null && entry.value != null ? lost : next).push(entry)
        continue
      }
      const value = newer.get(entry.key)!
      const fits = fitsAt(entry.provider, value)
      if (!fits && !stored.has(entry.key)) {
        // A queued delete stays: the user did remove what is stored there.
        const left = entry.value == null ? entry : leftToRemove(entry)
        if (left != null) next.push(left)
        if (left === entry) continue
        changed = true
        if (isSameSignIn) given.push(...own.replaced)
        else if (owner?.from != null) given.push(...replacedWith([entry]))
        continue
      }
      changed = true
      const replaced = replacedWith([entry], owner?.from != null)
      claims.delete(entryId(entry))
      if (isSameSignIn) claim(entry, { ...own, enqueuedAt: now }, replaced)
      else if (owner?.from != null)
        claim(entry, { enqueuedAt: now, from: owner.from, before: owner.id, session }, replaced)
      else settled.push([replaced, owner?.id])
      next.push({
        ...entry,
        value: fits ? value : null,
        attempts: 0,
        enqueuedAt: now,
        nextAttemptAt: now,
        afterRemoval: (fits && value != null && standsForRemoval(entry)) || undefined,
      })
      session.reached.set(entryId(entry), now)
      if (fits && isLarge({ key: entry.key, value })) origins.set(entryId(entry), { enqueuedAt: now, session })
    }
    if (changed) writeOutbox([...next, ...lost])
    drop(lost, 'accountChanged')
    void reportReplaced(given, undefined)
    for (const [replaced, by] of settled) void reportOthers(replaced, session, by)
  }

  /**
   * Finds out, as far as possible, whose these queued writes are, and who the
   * user of this session is there. Returns the claims of those that nobody can
   * name yet, but that were made in the same sign-in.
   */
  async function identifyOwners(entries: OutboxEntry[], session: Session): Promise<Set<Claim>> {
    const names = [...new Set(entries.map(e => e.provider))]
    await askThere(names, session)
    await askAround(session)
    await Promise.all(names.map(async (name) => {
      const queued = withClaims(entries.filter(e => e.provider === name))
      const owner = ownerAt(name, session)
      if (isNameless(name)) await settleUnnamed(queued)
      else if (owner?.id != null && owner.from == null)
        await settleClaims(queued, owner.id, { isOfNow: claim => isOfUser(session, claim, name), isThere: false })
    }))
    const ofSameSignIn = new Set<Claim>()
    await Promise.all(withClaims(stillQueued(entries)).map(async ({ entry, claim }) => {
      if (claim != null && await isOfUser(session, claim, entry.provider)) ofSameSignIn.add(claim)
    }))
    return ofSameSignIn
  }

  /** Whether a queued write is this owner's. Null when nobody can tell. */
  function isOf(e: OutboxEntry, owner: Owner | null): boolean | null {
    if (e.accountId == null && claimOf(e) != null) return null
    if (isNameless(e.provider)) return owner != null || !areSeveral() ? true : null
    if (owner == null) return null
    // It would have been reported if somebody else had signed in since.
    if (e.accountId == null && reportsAccountChanges(e.provider) && e.enqueuedAt >= followedSince) return true
    const account = e.accountId ?? named(readAccounts()[e.provider])
    if (account == null || owner.id == null) return null
    // It is surely another one's only where the owner is no guess.
    return account === owner.id || (owner.from == null ? false : null)
  }

  // --------------------------------------------------------------- accounts

  /** Bumped when a different account signs in to any provider. A read may have found something of either user. */
  let accountEpoch = 0
  /**
   * How often that concerned the user of a provider. A write issued before it
   * must neither be sent there nor queued after it: it is the previous user's data.
   */
  let switches: ReadonlyMap<ProviderName, number> = new Map()

  function noteSwitch(names: ProviderName[]): void {
    accountEpoch += 1
    switches = new Map([...switches, ...names.map((name): [ProviderName, number] => [name, switchesOf(name) + 1])])
  }

  function switchesOf(name: ProviderName, { switches: then } = { switches }): number {
    return then.get(name) ?? 0
  }

  /** Since when account changes are followed, without a gap in which one could have been missed. */
  let followedSince = createdAt
  /** The accounts providers named since then. A map for every reported switch, see {@link Session.names}. */
  let seenAccounts = new Map<ProviderName, string>()
  /** The providers found available since then. */
  const seenAvailable = new Set<ProviderName>()
  /** When another user was last found somewhere, without that being reported. */
  let switchNoticedAt = -Infinity
  const users = createStoreUsers()

  /**
   * Begins an operation. Whose data it is about is decided now, when the app
   * makes the call, not when a request gets its turn.
   *
   * A provider that reports account switches is covered by `epoch`. One that
   * does not has to be asked for a view of itself at this moment. That calls
   * into the app, for a token, so it is done only for the providers in `ahead`,
   * which the operation is sure to need or which are in use anyway. Any other
   * one is asked once the operation gets to it.
   */
  function begin(ahead: readonly ProviderName[]): Session {
    const session = noteMoment(ahead)
    for (const name of ahead) void session.isThere(name)
    return session
  }

  /** {@link begin} without looking who is available. */
  function noteMoment(ahead: readonly ProviderName[]): Session {
    const views = new Map<ProviderName, CloudProvider>()
    const there = new Map<ProviderName, Promise<boolean>>()
    const found = new Set<ProviderName>()
    const at = (name: ProviderName): CloudProvider => {
      const known = views.get(name)
      if (known != null) return known
      const p = resolveProvider(name)
      const view = asOfNow(p)
      if (view !== p) madeAt.set(view, nextQuestion())
      views.set(name, view)
      return view
    }
    for (const name of ahead) at(name)
    return {
      epoch: accountEpoch,
      switches,
      at,
      isThere: (name) => {
        const answer = there.get(name) ?? isAvailable(at(name)).then((isIt) => {
          if (isIt) found.add(name)
          return isIt
        })
        there.set(name, answer)
        return answer
      },
      found,
      onRecord: readAccounts(),
      names: seenAccounts,
      seen: new Set(seenAvailable),
      ahead: new Set(ahead),
      asked: new Map(),
      accounts: new Map(),
      away: new Set(),
      reached: new Map(),
      held: new Set(),
      outdone: new Map(),
      user: users.caller(),
    }
  }

  /**
   * Whether somebody else has signed in to the provider since, going by what was
   * reported. One that is asked who its user is gives a write up by itself, see
   * {@link Session.at}.
   */
  function isOver(session: Session, provider: ProviderName): boolean {
    return switchesOf(provider, session) !== switchesOf(provider) && !isAskedForAccount(provider)
  }

  /**
   * Whether another user of the one provider, which has reported it, is another
   * one of the other as well. The Apple ones share their account. Of the rest,
   * whoever reports or names its own user speaks for itself, and for one that
   * can do neither nobody knows: whoever used it may be gone too.
   */
  function concerns(reported: ProviderName, name: ProviderName): boolean {
    if (name === reported) return true
    if (!reportsAccountChanges(name)) return !namesAccounts(name)
    return APPLE_PROVIDERS.has(name) && APPLE_PROVIDERS.has(reported)
  }

  /** A resolver weighs what everybody has. A plain read mostly ends at the first provider. */
  function beginRead(): Session {
    return begin(resolveValue == null ? options.providers.slice(0, 1) : options.providers)
  }

  /**
   * On record for a provider whose user changed and has not been named since.
   * No provider answers with it, so it differs from whoever is named next.
   */
  const UNNAMED = '\u0000unnamed'
  /** The same for one that has never named anybody. It may not be able to, so nothing waits for that. */
  const NEVER_NAMED = '\u0000never named'

  /** Under this name it is on record that several people use the app. */
  const SEVERAL = '\u0000several'

  function noteSeveral(): void {
    const accounts = readAccounts()
    if (accounts[SEVERAL] == null) storage.set(ACCOUNTS_KEY, JSON.stringify({ ...accounts, [SEVERAL]: 'yes' }))
  }

  /**
   * Whether another user was ever noticed at any provider. As long as there is
   * only one, a provider that cannot name its user is taken to be theirs.
   */
  function areSeveral(): boolean {
    return readAccounts()[SEVERAL] != null
  }

  /** The account, where it is one a provider named. */
  function named(account: string | null | undefined): string | undefined {
    return account == null || account.startsWith('\u0000') ? undefined : account
  }

  function readAccounts(): Record<string, string> {
    try {
      const parsed: unknown = JSON.parse(storage.get(ACCOUNTS_KEY) ?? '{}')
      if (parsed != null && typeof parsed === 'object') return parsed as Record<string, string>
    }
    catch {
      // Unreadable is the same as not known.
    }
    return {}
  }

  /**
   * Notes who is signed in to a provider, and settles what is queued for it
   * without an account.
   *
   * Where the account is the one on record, or nobody is on record, the entries
   * are this account's. Where it is another one, somebody signed in since, and
   * nobody recorded on which side of that an entry was written:
   *
   * - left by an earlier run, or from before account changes were followed, it
   *   is dropped;
   * - written since, before anybody was named, it is the current user's
   *   if the provider reports account changes, as it would have reported one
   *   since. A provider that reports none may have changed hands after the
   *   write, so there it is dropped as well.
   *
   * An entry that already names an account keeps it: a flush drops it under
   * any other one. One with a claim is left to the flush, which asks whose it is.
   *
   * `question` is which lookup this answers, see {@link nextQuestion}. Answers
   * can overtake one another, and only the one to the latest question tells who
   * is there now.
   */
  function rememberAccount(provider: ProviderName, id: string, question: number): void {
    if (question < (answered.get(provider) ?? 0)) return
    answered.set(provider, question)

    const known = seenAccounts.get(provider)
    const queue = readOutbox()
    const isOpen = (e: OutboxEntry): boolean =>
      e.provider === provider && e.accountId == null && claimOf(e) == null
    if (known === id && !queue.some(isOpen)) return

    // The switch may be reported only after the new one was named.
    if (known != null && known !== id) seenAccounts = new Map(seenAccounts)
    seenAccounts.set(provider, id)
    const { accounts: seen } = users.present()
    const last = known ?? seen.get(provider)
    if (last == null) seen.set(provider, id)
    const accounts = readAccounts()
    const previous = accounts[provider]
    if (previous !== id) storage.set(ACCOUNTS_KEY, JSON.stringify({ ...accounts, [provider]: id }))

    const switched = previous != null && previous !== id
    if (known == null ? switched && named(previous) != null : known !== id) noteOtherUser()
    const reported = switched && known == null && reportsAccountChanges(provider)
    const isGone = (e: OutboxEntry): boolean =>
      isOpen(e) && switched && !(reported && e.enqueuedAt >= followedSince)
    if (queue.some(isOpen)) {
      writeOutbox(queue.filter(e => !isGone(e)).map(e => (isOpen(e) ? { ...e, accountId: id } : e)))
      for (const entry of queue.filter(isGone)) reportDropped(entry, 'accountChanged')
    }

    // Or never, when there was a time in which nobody listened.
    if (last != null && last !== id && (known == null || !reportsAccountChanges(provider))) tellOfSwitch(provider)
  }

  /**
   * Whether the present user of a provider is who saved this queued value, which
   * is too large for it. What it has of the key is an older copy then, and
   * another person's otherwise. Undefined when nobody can tell at this moment.
   *
   * The session in which it was saved knows, or can find out. After a restart
   * all there is to go by are the accounts that were signed in together.
   */
  async function hasOlderCopy(p: CloudProvider, entry: OutboxEntry): Promise<boolean | undefined> {
    const { name } = p
    const origin = originOf(entry)
    const wasThere = origin != null && origin.ahead.has(name) && await origin.isThere(name)
    if (p.getAccountId == null) return wasThere ? !isOver(origin, name) : !areSeveral()
    const account = entry.accountId ?? seenAccounts.get(entry.provider)
    // Who shares it may have been there without an account here.
    const isOnlyOne = (): boolean => account == null
      || new Set(groupsWith(entry.provider, account).map(group => group[name])).size < 2
      || !isShared(entry.provider, account)
    if (origin == null) return isOnlyOne()
    if (wasThere) {
      const isSame = reportsAccountChanges(name) ? !isOver(origin, name) : await areOfOneSignIn(origin.at(name), p)
      if (isSame === true) return true
    }
    const now = await sharedLookup(p)
    if (now == null) return undefined
    await askAround(origin)
    // Whoever is here now was elsewhere only seen with other accounts than the one who saved it.
    const isAnother = areSeveral() && namedIn(origin).some(([other, id]) => {
      const ids = accountsWith([[name, now]], other)
      return ids.length > 0 && !ids.includes(id)
    })
    const { id, from } = ownerAt(name, origin) ?? {}
    if (from == null) return id == null ? !isAnother && isOnlyOne() : id === now
    const { enqueuedAt } = entry
    const claim = { enqueuedAt, from, before: id, session: origin, question: questions, replaced: [] }
    const writer = await ownerOf(claim, name, now)
    if (writer === undefined) return undefined
    return writer == null ? !isAnother && isOnlyOne() : writer === now
  }

  /**
   * Another user has turned up somewhere. That does not concern the other
   * providers, but for those that cannot name anybody: whoever used them may be
   * gone as well. If they are still in use, the next operation finds that out.
   * With one that would not even report it go the removals that wait there.
   */
  function noteOtherUser(): void {
    noteSeveral()
    switchNoticedAt = Date.now()
    forgetSignIns()
    for (const name of [...seenAvailable])
      if (!namesAccounts(name)) {
        seenAvailable.delete(name)
        invalidateAvailability(name)
      }

    const isUnknown = (name: ProviderName): boolean => !namesAccounts(name) && !reportsAccountChanges(name)
    drop(readOutbox().filter(e => e.sessionOnly === true && isUnknown(e.provider)), 'accountChanged')
  }

  /** After a switch, nobody knows who is signed in to a provider that has to be asked, nor to those it concerns. */
  function forgetSignIns(isConcerned: (name: ProviderName) => boolean = () => false): void {
    for (const name of [...signedIn]) if (isConcerned(name) || !reportsAccountChanges(name)) signedIn.delete(name)
  }

  /**
   * Another user has turned up at a provider that has not reported it. What it
   * has cached goes, and the app hears of it like of a reported switch. What is
   * queued here names its account and stays, for the flush to check.
   */
  function tellOfSwitch(provider: ProviderName): void {
    users.next(seenAccounts)
    invalidateAvailability(provider)
    fullSince.delete(provider)
    signedIn.add(provider)
    try {
      resolveProvider(provider).clearCaches?.()
    }
    catch {
      // It keeps its caches, which it was told to drop as well as can be.
    }
    tellAccountListeners({ provider, status: 'available', identityChanged: true })
  }

  function tellAccountListeners(e: AccountChangeEvent): void {
    for (const l of [...accountListeners]) notify(() => l(e))
  }

  /** Providers that failed when the store wanted to hear of their account changes. */
  const unheard = new Set<CloudProvider>()

  function reportsAccountChanges(provider: ProviderName): boolean {
    try {
      const p = resolveProvider(provider)
      return p.onAccountChange != null && !unheard.has(p)
    }
    catch {
      return false
    }
  }

  /**
   * Whether the provider's user is found out by asking it, as it reports no
   * changes. What another provider reports is not about this one's user then.
   */
  function isAskedForAccount(provider: ProviderName): boolean {
    return namesAccounts(provider) && !reportsAccountChanges(provider)
  }

  function namesAccounts(provider: ProviderName): boolean {
    try {
      return resolveProvider(provider).getAccountId != null
    }
    catch {
      return false
    }
  }

  /**
   * Who is signed in to a provider that can tell. Null when it does not say, and
   * undefined when it could not be asked at this moment. {@link UNNAMED} for a
   * view of the very moment that somebody else signed in.
   *
   * Never rejects, also for a provider that throws or answers without a promise.
   * The provider is called before this returns.
   */
  async function accountOf(p: CloudProvider): Promise<string | null | undefined> {
    try {
      // Always with a limit: reads and flushes wait for the answer, and one
      // that never came would hold them up for good.
      const id: unknown = await withTimeout(p.getAccountId!(), timeoutMs ?? ACCOUNT_LOOKUP_MS, p.name)
      return typeof id === 'string' && id !== '' ? named(id) ?? null : null
    }
    catch (e) {
      const error = normalizeError(e, p.name)
      if (isCancelled(error)) return UNNAMED
      return isRetryable(error) ? undefined : null
    }
  }

  /** Counts the lookups, and the latest one answered per provider - see {@link rememberAccount}. */
  let questions = 0
  const answered = new Map<ProviderName, number>()
  /**
   * The question a view of a provider stands for. It answers for the user of the
   * moment it was made, so its answer is as old as that, however late it is
   * asked: a write that has waited for its turn asks after others have found
   * another user there.
   */
  const madeAt = new WeakMap<CloudProvider, number>()

  function nextQuestion(): number {
    questions += 1
    return questions
  }

  /**
   * {@link accountOf}, and notes the answer. An operation of its own: a write
   * can be over sooner, and is only known to be this user's if nobody else has
   * signed in until the answer is there.
   */
  function askAccount(p: CloudProvider): Promise<string | null> {
    const answer = operation(async () => {
      const before = switchesOf(p.name)
      const question = madeAt.get(p) ?? nextQuestion()
      const id = named(await accountOf(p)) ?? null
      if (id != null && before === switchesOf(p.name)) rememberAccount(p.name, id, question)
      return id
    })
    if (madeAt.has(p)) lastAnswers.set(p, answer)
    return answer
  }

  /**
   * What each view was asked last. A write that finds its provider available has
   * asked who is there, and offline it would send that request twice.
   */
  const lastAnswers = new WeakMap<CloudProvider, Promise<string | null>>()

  /** Account lookups running now, so a burst of operations shares one. */
  const accountLookups = new Map<CloudProvider, Promise<string | null>>()

  /** {@link askAccount}, or the answer of the lookup that is running already. */
  function sharedLookup(p: CloudProvider): Promise<string | null> {
    const running = accountLookups.get(p)
    if (running != null) return running
    const mine = askAccount(p).then((id) => {
      if (accountLookups.get(p) === mine) accountLookups.delete(p)
      return id
    })
    accountLookups.set(p, mine)
    return mine
  }

  /**
   * Finds out who is signed in to a provider. Asked as soon as the provider is
   * seen available, not only by a write: the account remembered from an earlier
   * run may be the previous user's, and a removal queued while signed out is
   * filed under it. Once it is known, only `again` asks once more.
   */
  async function confirmAccount(p: CloudProvider, again = false): Promise<void> {
    if (p.getAccountId == null || (!hasQueue() && accountListeners.size === 0)) return
    if (!again && seenAccounts.has(p.name)) return
    // Not known is left for the next operation to ask again.
    await sharedLookup(p)
  }

  /**
   * Whose a write is that this run queued before anybody could tell.
   *
   * The providers as the write had them are asked first. If `isOfNow` can tell
   * by the sign-in, it is the current user's in any case. Where they
   * cannot say any more, for a token that has expired, the others may know who
   * it was, see {@link saidElsewhere}. If nobody does it is the current user's
   * as well, unless another one was on record: null then, for nobody's. Null as
   * well for somebody who has no account at this provider, or when a hook has
   * made the write for somebody else. Undefined as long as one of them cannot be
   * asked or has named nobody since, and may still be able to say it.
   */
  async function ownerOf(
    claim: Claim,
    provider: ProviderName,
    current: string | undefined,
    isOfNow?: (claim: Claim) => Promise<boolean>
  ): Promise<string | null | undefined> {
    const owner = await likelyOwner(claim, provider, current, isOfNow)
    const meant = claim.session.user?.accounts.get(provider)
    return owner == null || meant == null || owner === meant ? owner : null
  }

  async function likelyOwner(
    claim: Claim,
    provider: ProviderName,
    current: string | undefined,
    isOfNow: (claim: Claim) => Promise<boolean> = () => Promise.resolve(false)
  ): Promise<string | null | undefined> {
    const { from, before, question, session } = claim
    const said = await Promise.all(from.map(accountOf))
    const known = from.flatMap(({ name }, i): [ProviderName, string][] => {
      const id = said[i]
      return id == null ? [] : [[name, id]]
    })
    const isMere = isGuess(claim, provider)
    const own = isMere ? undefined : named(known[0]?.[1])
    if (own != null) return own
    if (isMere) known.push(...namedIn(session).filter(([name]) => !from.some(p => p.name === name)))
    const open = from.flatMap(({ name }, i) => (said[i] === undefined ? [name] : []))
    const owner = areAwaited(open, known) ? undefined : accountWith(known, provider, before)
    if (owner != null) return owner
    if (await isOfNow(claim)) return current
    if (open.length > 0) return undefined
    if (known.length > 0) return null

    const isSilent = ({ name }: CloudProvider): boolean => (answered.get(name) ?? 0) <= question
    const silent = from.filter(p => isSilent(p) && p.name !== provider)
    await Promise.all(silent.map(({ name }) => confirmAccount(resolveProvider(name), true)))
    // One that has never named anybody may never do so.
    if (from.some(p => isSilent(p) && !wasNeverNamed(p.name))) return undefined

    const others = await saidElsewhere(session)
    const theirs = accountWith(others ?? [], provider, before)
    if (theirs != null) return theirs
    const isLikely = before === current || (before == null && !(isGuess(claim, provider) && areSeveral()))
    // Nobody else is known to have used it, so there is nothing to wait for.
    const isOnlyOne = new Set(readTogether().flatMap(group => group[provider] ?? [])).size < 2
    if (others == null) return isLikely && isOnlyOne ? current : undefined
    // They name somebody else than who has the account on record.
    const isAnother = before != null && others.some(([name]) => accountsWith([[provider, before]], name).length > 0)
    return isLikely && !isAnother ? current : null
  }

  /** Who those providers that could say it when an operation was made say that its user is there. */
  function namedIn(session: Session, names = [...session.asked.keys()]): [ProviderName, string][] {
    return names.flatMap((name): [ProviderName, string][] => {
      const id = accountIn(session, name)
      return id == null ? [] : [[name, id]]
    })
  }

  /**
   * Who the providers of an operation say that its user is there: those that did
   * when it was made, or can by now. Undefined while that does not tell who it
   * is, and one of them may be able to that cannot be asked, see {@link areAwaited}.
   */
  async function saidElsewhere(session: Session): Promise<[ProviderName, string][] | undefined> {
    const names = [...session.asked.keys()]
    const said = await Promise.all(names.map(async name => accountIn(session, name) ?? await askedAgain(name, session)))
    const known = names.flatMap((name, i): [ProviderName, string][] => {
      const id = said[i]
      return id == null ? [] : [[name, id]]
    })
    return areAwaited(names.filter((_, i) => said[i] === undefined), known) ? undefined : known
  }

  /**
   * Finds out, as far as possible, whose these writes are that this run queued
   * before anybody could tell, see {@link ownerOf}, and marks those that still
   * are in the queue. Where nobody can say it yet, they wait.
   *
   * What is nobody's is given up, unless `current` need not be who is there now.
   * A removal that was queued just in case goes without a word then.
   */
  async function settleClaims(
    queued: Queued[],
    current: string,
    { isOfNow, isThere = true }: { isOfNow?: (claim: Claim) => Promise<boolean>; isThere?: boolean } = {}
  ): Promise<void> {
    const open = queued.flatMap(({ entry, claim }) =>
      (claim == null || claim.owner !== undefined ? [] : [{ entry, claim }]))
    if (open.length === 0) return
    const owners = await Promise.all(open.map(({ entry, claim }) => ownerOf(claim, entry.provider, current, isOfNow)))
    const live = new Map(stillQueued(open.map(({ entry }) => entry)).map(e => [entryId(e), e]))
    const changes = new Map<string, OutboxEntry>()
    const settled: [Queued[], string][] = []
    const nobodys: OutboxEntry[] = []
    for (const [i, { entry, claim }] of open.entries()) {
      const owner = owners[i]
      // Not known yet, or settled by another operation meanwhile.
      if (owner === undefined || claim.owner !== undefined || (owner == null && !isThere)) continue
      claim.owner = owner
      const e = live.get(entryId(entry))
      if (e == null || claimOf(e) !== claim) continue
      if (owner == null) {
        nobodys.push(e)
        continue
      }
      settled.push([claim.replaced, owner])
      originOf(e)?.accounts.set(e.provider, owner)
      changes.set(entryId(e), { ...e, accountId: owner, sessionOnly: undefined })
    }
    if (settled.some(([, owner]) => owner !== current)) noteSeveral()
    for (const id of changes.keys()) claims.delete(id)
    rewrite(changes)
    const isJustInCase = (e: OutboxEntry): boolean => e.accountId == null && isAssumed(e)
    const [silent, others] = [nobodys.filter(isJustInCase), nobodys.filter(e => !isJustInCase(e))]
    drop(silent)
    drop(others, 'accountChanged')
    for (const [replaced, by] of settled) await reportReplaced(replaced, by)
  }

  /**
   * {@link settleClaims} for writes to a provider that names nobody. They were
   * made while nobody was signed in there, and nobody could say by whom. If it
   * was not the one person known until then, they are not for this provider.
   */
  async function settleUnnamed(queued: Queued[]): Promise<void> {
    await Promise.all(queued.map(async ({ entry, claim }) => {
      if (claim == null || claim.owner !== undefined || !isGuess(claim, entry.provider)) return
      const isOurs = await isOfOnlyOne(claim)
      // Read afresh: another operation may have settled it meanwhile.
      if (isOurs === undefined || claim.owner !== undefined) return
      claim.owner = isOurs ? UNNAMED : null
      if (claimOf(entry) !== claim) return
      if (isOurs) claims.delete(entryId(entry))
      else drop([entry], entry.value == null ? undefined : 'accountChanged')
    }))
  }

  /**
   * Whether a write is of the one person that was on record when it was made,
   * as far as the other providers of its operation can say. Where they never
   * will, it is unless several people use the app. Undefined while they cannot
   * be asked.
   */
  async function isOfOnlyOne({ session }: Claim): Promise<boolean | undefined> {
    const said = await saidElsewhere(session)
    if (said == null) return undefined
    const isSame = said.flatMap(([name, id]) => {
      const before = named(session.onRecord[name])
      return before == null || (before === id && isShared(name, id)) ? [] : [before === id]
    })
    return isSame.length > 0 ? !isSame.includes(false) : !areSeveral()
  }

  /**
   * Notes whose write it is as it starts. The id is looked up alongside the
   * write, never ahead of it, so it costs the write no time. An entry queued
   * before the answer arrives goes without it, see {@link accountIn}.
   *
   * The writes of one burst share a lookup where the provider reports account
   * changes: a user who signs in while it runs is reported, and the answer is
   * not used then. Any other provider is asked once for every write.
   */
  function askWhose(p: CloudProvider, session: Session): void {
    if (p.getAccountId == null || !hasQueue()) return
    // Asked right here, so that the answer is ahead of the write's own.
    const answer = reportsAccountChanges(p.name) ? sharedLookup(p) : lastAnswers.get(p) ?? askAccount(p)
    const earlier = session.asked.get(p.name)
    session.asked.set(p.name, answer.then(async (id) => {
      if (id != null && !isOver(session, p.name)) {
        session.accounts.set(p.name, id)
        noteTogether(session)
      }
      await earlier
    }))
  }

  /** {@link askWhose} at those of the providers that the session has not got to, but where somebody was signed in. */
  async function askThere(names: ProviderName[], session: Session): Promise<void> {
    await Promise.all(names.map(async (name) => {
      if (session.ahead.has(name) && !session.asked.has(name) && await session.isThere(name))
        askWhose(session.at(name), session)
    }))
  }

  /** Waits until those that were asked whose this is have answered. */
  async function identified({ asked }: Session): Promise<void> {
    await Promise.all(asked.values())
  }

  /**
   * {@link identified}, for what depends on who that is at a provider this did
   * not get to. Several people may share the accounts named so far, so the other
   * ones in use are asked as well then.
   */
  async function askAround(session: Session): Promise<void> {
    if (areSeveral()) await askThere(options.providers, session)
    await identified(session)
  }

  // The store knows accounts, not people. It takes accounts to be one person's
  // when they have been signed in at the same time.

  /** The accounts that were, by provider. Those seen last come first. */
  function readTogether(): Record<string, string>[] {
    try {
      const parsed: unknown = JSON.parse(storage.get(TOGETHER_KEY) ?? '[]')
      if (Array.isArray(parsed))
        return parsed.filter((group): group is Record<string, string> => group != null && typeof group === 'object')
    }
    catch {
      // Unreadable is the same as not known.
    }
    return []
  }

  /** Whether these accounts are noted, in the group that was seen last. */
  function areNoted(accounts: [ProviderName, string][], [latest]: Record<string, string>[]): boolean {
    return latest != null && accounts.every(([name, id]) => latest[name] === id)
  }

  /** Notes the accounts named in this session. Only those of one moment: a later one can be somebody else's. */
  function noteTogether({ accounts, ahead }: Session): void {
    const present = [...accounts].filter(([name]) => ahead.has(name))
    const groups = readTogether()
    if (present.length < 2 || areNoted(present, groups)) return
    const latest = groups.find(group => areNoted(present, [group])) ?? Object.fromEntries(present)
    const isPart = (group: Record<string, string>): boolean =>
      Object.entries(group).every(([name, id]) => latest[name] === id)
    storage.set(TOGETHER_KEY, JSON.stringify([latest, ...groups.filter(g => !isPart(g))].slice(0, MAX_TOGETHER)))
  }

  /**
   * Has the providers in use say who is there now, all at the same moment. Not
   * where that is known: the accounts they named last belong together.
   */
  async function askTogether(): Promise<void> {
    if (!hasQueue()) return
    const seen = options.providers.flatMap((name): [ProviderName, string][] => {
      const id = seenAvailable.has(name) ? seenAccounts.get(name) : undefined
      return id == null ? [] : [[name, id]]
    })
    if (seen.length < 2 || areNoted(seen, readTogether())) return
    const session = noteMoment(seen.map(([name]) => name))
    for (const [name] of seen) askWhose(session.at(name), session)
    await identified(session)
  }

  /**
   * The account at `provider` of the person who has one of these. Who has had
   * several there may have used `last` since, or else it is the latest.
   */
  function accountWith(
    accounts: [ProviderName, string][],
    provider: ProviderName,
    last: string | undefined
  ): string | undefined {
    const ids = accountsWith(accounts, provider)
    return ids.find(id => id === last) ?? ids[0]
  }

  /**
   * All the accounts at `provider` that were seen together with these, the
   * latest first. Several people can share one of these. So where another one
   * was seen with somebody there as well, it has to be with the same one.
   */
  function accountsWith(accounts: [ProviderName, string][], provider: ProviderName): string[] {
    const groups = readTogether().filter(group =>
      group[provider] != null && accounts.every(([name, id]) => (group[name] ?? id) === id))
    const seen = accounts
      .map(([name, id]) => groups.filter(group => group[name] === id).map(group => group[provider]))
      .filter(ids => ids.length > 0)
    return [...new Set(seen[0])].filter(id => seen.every(ids => ids.includes(id)))
  }

  /**
   * Whether an account was seen together with several others at one provider. A
   * family may share it then, and it does not tell which of them somebody is.
   */
  function isShared(name: ProviderName, account: string): boolean {
    const groups = groupsWith(name, account)
    return options.providers.some(other => new Set(groups.flatMap(group => group[other] ?? [])).size > 1)
  }

  function groupsWith(name: ProviderName, account: string): Record<string, string>[] {
    return readTogether().filter(group => group[name] === account)
  }

  /**
   * Whether to wait until these providers can say who somebody is. Not if others
   * have said it, unless there are several people, who may share an account.
   */
  function areAwaited(open: ProviderName[], known: [ProviderName, string][]): boolean {
    return open.length > 0 && (known.length === 0 || areSeveral())
  }

  /**
   * Whose a write of this session is at a provider that it did not get to. Null
   * when nobody can tell: what is there may be somebody else's then, and has to
   * stay as it is.
   *
   * It goes by who those that it got to say that this is. When they cannot tell
   * now, offline for example, it is taken to be whoever was there last until they
   * can, and to be somebody's unknown if that one has no account here.
   */
  function ownerAt(provider: ProviderName, session: Session): Owner | null {
    const here = session.accounts.get(provider)
    if (here != null) return { id: here }

    const last = resolveProvider(provider).getAccountId == null ? undefined : named(session.onRecord[provider])
    const others = [...session.asked.keys()].filter(name => name !== provider)
    const known = namedIn(session, others)
    const ids = accountsWith(known, provider)
    const id = ids.find(id => id === last) ?? ids[0]
    if (session.asked.has(provider) && !session.away.has(provider)) {
      // Somebody was signed in there, who only could not be named at that moment.
      const own = ownerIn(session, provider)
      if (own.id != null) return own
      if (own.from != null) return { id: id ?? last, from: own.from }
      if (last == null && ids.length > 1) return null
    }
    const open = others.filter(name =>
      accountIn(session, name) == null && !session.away.has(name) && !isOver(session, name))
    const isOpen = areAwaited(open, known)
    if (id != null && !isOpen) return { id }

    if (known.length === 0 || isOpen) {
      const before = others.flatMap((name): [ProviderName, string][] => {
        const id = named(session.onRecord[name])
        return id == null ? [] : [[name, id]]
      })
      // One that has turned this away had somebody signed in up to then, who may be another one if there are several.
      const lastThere = session.away.has(provider) && !areSeveral() ? last : undefined
      const assumed = known.length > 0 ? id : accountWith(before, provider, last) ?? lastThere
      const from = (assumed != null ? open : open.filter(name => wereTogether(name, provider))).map(session.at)
      if (from.length > 0) return { id: assumed, from }
      if (assumed != null) return areSeveral() ? null : { id: assumed }
    }
    // A provider that never names anybody. Had its user changed since it was
    // seen in use, that would have been noticed. But who of several people they
    // are is known only if they were signed in at that very moment.
    const isOnlyOne = wasInUse(provider, session) && !areSeveral()
    const isHere = session.found.has(provider) && !session.away.has(provider)
    if (last == null) {
      if (isAskedForAccount(provider) || !(isOnlyOne || isHere)) return null
      if (isHere || known.length > 0) return {}
      // Somebody else may have come whom the others could not name yet.
      const from = others.filter(name => named(session.onRecord[name]) != null).map(session.at)
      return from.length > 0 ? { from } : {}
    }
    // Nor do the others ever name anybody.
    return known.length === 0 && isOnlyOne && others.every(reportsAccountChanges) ? { id: last } : null
  }

  /** Whether the provider was found available in this run, before somebody else signed in. */
  function wasInUse(provider: ProviderName, { seen, found, names, accounts }: Session): boolean {
    // This may be the operation that somebody else was found out with. What was seen before it is of the last one.
    const isNew = [...accounts].some(([name, id]) => (names.get(name) ?? id) !== id)
    return seenAvailable.has(provider) || found.has(provider) || (seen.has(provider) && !isNew)
  }

  /**
   * Whether an account is known to be of somebody else than who uses the store
   * now: another one is signed in to that provider, or nobody is, and who is
   * there elsewhere was never seen together with this one, while others were.
   * Goes by what is known, without asking anybody.
   */
  function isAnothers(provider: ProviderName, account: string): boolean {
    const present = [...seenAccounts].filter(([name]) => signedIn.has(name))
    const here = present.find(([name]) => name === provider)
    if (here != null) return here[1] !== account
    const isTheirs = (): boolean => accountsWith(present, provider).includes(account)
    return present.some(([name]) => accountsWith([[provider, account]], name).length > 0) && !isTheirs()
  }

  /** Those of these queued writes that are not known to be another user's, see {@link isAnothers}. */
  function ownAmong(entries: OutboxEntry[]): OutboxEntry[] {
    const others = new Map<string, boolean>()
    return entries.filter((e) => {
      if (e.accountId == null || claimOf(e) != null) return true
      const id = pairId(e.provider, e.accountId)
      const isOther = others.get(id) ?? isAnothers(e.provider, e.accountId)
      others.set(id, isOther)
      return !isOther
    })
  }

  /** Whether anybody was ever signed in to both at the same time. */
  function wereTogether(one: ProviderName, other: ProviderName): boolean {
    return readTogether().some(group => group[one] != null && group[other] != null)
  }

  function nobodyAt(provider: string): CloudSyncError {
    return new CloudSyncError(
      ErrorCode.NOT_SIGNED_IN,
      `[RNCloudSync] Nobody was signed in to '${provider}' when this call was made.`,
      { provider }
    )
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
  function writing<T>(
    keys: string[],
    fn: (session: Session) => Promise<T>,
    session = begin(options.providers)
  ): Promise<T> {
    bump(writeCounts, keys)
    return withKeys(WHOLE_STORE, keys, async () => {
      try {
        await assertStillThere(session)
        return await fn(session)
      }
      finally {
        bump(writeCounts, keys)
      }
    })
  }

  /**
   * Ends a write that a hook makes for the user it was rendered for, when they
   * are not who is signed in. The store knows that by itself only where a switch
   * is reported, or if it has asked since.
   */
  async function assertStillThere({ user, ahead, at }: Session): Promise<void> {
    await Promise.all([...user?.accounts ?? []].map(async ([name, before]) => {
      if (!ahead.has(name) || (reportsAccountChanges(name) && seenAccounts.get(name) === before)) return
      const now = await sharedLookup(at(name))
      if (now != null && now !== before) throw accountSwitched(name)
    }))
  }

  function isHeld({ key }: { key: string }): boolean {
    return keyLocks.has(pairId(WHOLE_STORE, key))
  }

  /**
   * The entries whose key no write or repair is running for, after waiting for
   * those that run now. Not for ever: an app's own provider or codec may never
   * answer, and must not hold up everything else that is queued.
   */
  async function onceFree(entries: OutboxEntry[]): Promise<OutboxEntry[]> {
    const running = entries.flatMap(({ key }) => keyLocks.get(pairId(WHOLE_STORE, key)) ?? [])
    if (running.length > 0) await withTimeout(Promise.all(running), RUNNING_WRITE_WAIT_MS).catch(() => undefined)
    return entries.filter(e => !isHeld(e))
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
    if (name !== 'icloudKV' && APPLE_PROVIDERS.has(name)) return tiering.recordMaxBytes
    return null
  }

  function limitFor(provider: CloudProvider): number | null {
    return limitForName(provider.name)
  }

  /** Whether the value is too large for the provider. */
  function outgrows(value: string | null, name: ProviderName): boolean {
    return value != null && !fitsWithin(value, limitForName(name) ?? Infinity)
  }

  /** Whether the value is too large for any provider of the store. */
  function isLarge({ value }: WriteItem): boolean {
    return options.providers.some(name => outgrows(value, name))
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
    preferred: CloudProvider,
    session: Session
  ): Promise<CloudProvider> {
    if (canHold(preferred, value)) return preferred

    const bytes = byteLength(value)
    for (const name of options.providers) {
      if (name === preferred.name) continue
      const candidate = session.at(name)
      if (!canHold(candidate, value)) continue
      if (!(await session.isThere(name))) continue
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

  /**
   * Ends a read that another user's sign-in has overtaken. It may have found
   * something of either user by now, or of both.
   */
  function assertSameUser({ epoch }: Session): void {
    if (epoch !== accountEpoch) throw overtaken()
  }

  function overtaken(): CloudSyncError {
    return cancelled(undefined, 'A different account signed in while this was read.')
  }

  /** What a read goes by instead of a provider's own copies. */
  interface Waiting {
    /** The writes still queued for it, by key. The app was told that they are done. */
    waiting: Map<string, OutboxEntry>
    /**
     * The keys another provider is still to get a value of that is too large for
     * this one. The older copy here stays until that value is stored, or it
     * might be the only one there is, but it is not to be read.
     */
    outgrown: Set<string>
  }

  /**
   * Goes by the queue as it is at this moment, and only then finds out whose the
   * writes are, which can take a while. A write that is saved meanwhile can move
   * from one provider's queue to another's, and in two looks at the queue it would
   * be seen at neither.
   */
  async function waitingAt(p: CloudProvider, keys: string[], session: Session): Promise<Waiting> {
    const asked = new Set(keys)
    const queued = withClaims(readOutbox().filter(e => asked.has(e.key)))
    const large = queued.filter(({ entry }) => outgrows(entry.value, p.name))
    const waiting = byKey(await ofThisUser(p, queued.filter(({ entry }) => entry.provider === p.name)))
    const outgrown = new Set<string>()
    for (const name of options.providers) {
      const theirs = large.filter(({ entry }) => entry.provider === name && !waiting.has(entry.key))
      if (theirs.length === 0 || !(await session.isThere(name))) continue
      const mine = await ofThisUser(session.at(name), theirs)
      const areOlder = await Promise.all(mine.map(e => hasOlderCopy(p, e)))
      for (const [i, { key }] of mine.entries()) if (areOlder[i] === true) outgrown.add(key)
    }
    return { waiting, outgrown }
  }

  /** One provider's value for a key, decoded, or null when it has none. */
  async function readOne(p: CloudProvider, key: string, session: Session): Promise<string | null> {
    const { waiting, outgrown } = await waitingAt(p, [key], session)
    if (outgrown.has(key)) return null
    const queued = waiting.get(key)
    const value = queued == null ? await run(p, () => p.getItem(key)) : queued.value
    return value == null ? null : await decode(key, value)
  }

  /** What there is of a key at one provider, for a resolver to choose from. */
  interface Answer {
    provider: CloudProvider
    /** The provider's own copy, or null when it has none. Undefined when that could not be told. */
    stored?: ItemWithMeta | null
    /** The value this device still has to send there. */
    queued?: ItemWithMeta
    /** The entry of the queue that says so, or that the copy is to be removed. */
    entry?: OutboxEntry
    /** Why there is no telling. */
    error?: CloudSyncError
  }

  /**
   * Never rejects. `withMeta` only where the server's timestamp is of use: on
   * Drive it takes a listing, and with it twice as long.
   */
  async function answerOf(p: CloudProvider, key: string, withMeta: boolean, session: Session): Promise<Answer> {
    const answer: Answer = { provider: p }
    try {
      const { waiting, outgrown } = await waitingAt(p, [key], session)
      // Neither something to choose from nor a target for the repair.
      if (outgrown.has(key)) return answer
      const entry = waiting.get(key)
      answer.entry = entry
      if (entry?.value != null) answer.queued = await decodeItem(key, itemOf(entry))
      // A copy that is about to be removed counts as gone.
      const item = entry?.value === null ? null : await fetchOne(p, key, withMeta)
      answer.stored = item == null ? null : await decodeItem(key, item)
    }
    catch (e) {
      answer.error = normalizeError(e, p.name)
    }
    return answer
  }

  /** A queued value, dated when it was queued. */
  function itemOf({ value, enqueuedAt }: OutboxEntry): ItemWithMeta {
    return { value: value!, modifiedAt: enqueuedAt }
  }

  async function decodeItem(key: string, item: ItemWithMeta): Promise<ItemWithMeta> {
    return { ...item, value: await decode(key, item.value) }
  }

  async function fetchOne(p: CloudProvider, key: string, withMeta: boolean): Promise<ItemWithMeta | null> {
    return withMeta && p.getItemWithMeta != null
      ? await run(p, () => p.getItemWithMeta!(key))
      : toItem(await run(p, () => p.getItem(key)))
  }

  /**
   * Many keys of one provider, in the order asked. With server timestamps when
   * a resolver uses them, so that `multiGet` resolves exactly as `getItem`
   * does. That is one request, unless the provider can only give them, or
   * anything at all, for one key at a time.
   */
  async function fetchMany(p: CloudProvider, keys: string[], withMeta: boolean): Promise<(ItemWithMeta | null)[]> {
    if (withMeta && p.multiGetWithMeta != null) return await run(p, () => p.multiGetWithMeta!(keys))
    if (p.multiGet != null && !(withMeta && p.getItemWithMeta != null))
      return (await run(p, () => p.multiGet!(keys))).map(toItem)
    return await readEach(keys, key => fetchOne(p, key, withMeta), p.name)
  }

  /** Keys that a provider has by its own listing, though they break its rules. */
  const listedAnyway = new Set<string>()

  /**
   * Whether the provider could have the key at all. A listing can hold keys only
   * some providers accept, for example ones saved before a stricter provider was
   * added, and asking that one would fail the whole request. An app that has
   * the check switched off knows better, and so does the provider itself.
   */
  function accepts(p: CloudProvider, key: string): boolean {
    return !validateKeys || findBrokenKeyRule(key, [p.name]) == null || listedAnyway.has(pairId(p.name, key))
  }

  /** What one provider said about the keys it was asked for. One in none of the maps is not there. */
  interface Copies extends Waiting {
    provider: CloudProvider
    found: Map<string, ItemWithMeta>
    /** The values waiting, for a resolver. For a plain read they are in `found`, as if they were there already. */
    queued: Map<string, ItemWithMeta>
    /** The keys it could not tell about, or whose value could not be decoded. */
    failed: Map<string, CloudSyncError>
    /** Set when it did not answer at all. All the keys are in `failed` then. */
    error?: CloudSyncError
  }

  /**
   * Reads many keys from one provider and decodes them. Never rejects.
   *
   * A key that cannot be read there says nothing about the others, and must not
   * send them to another provider, whose copies may be older. So a batch that
   * names the keys it failed for is made again without them, also where nobody
   * else can be asked for those: the caller gets to know all that cannot be read.
   *
   * A plain read has no use for a copy that is about to be replaced, so it is
   * not asked for. A resolver gets to see it: another device may have written
   * it since.
   */
  async function readCopies(
    p: CloudProvider,
    keys: string[],
    session: Session,
    resolve?: ResolveFn
  ): Promise<Copies> {
    const { waiting, outgrown } = await waitingAt(p, keys, session)
    const copies: Copies = { provider: p, waiting, outgrown, found: new Map(), queued: new Map(), failed: new Map() }
    const { found, queued, failed } = copies
    const withMeta = resolve != null && resolve.usesModifiedAt !== false
    const isSettled = (entry: OutboxEntry | undefined): boolean =>
      entry != null && (resolve == null || entry.value == null)
    let wanted = keys.filter(key => accepts(p, key) && !outgrown.has(key) && !isSettled(waiting.get(key)))

    for (let round = 1; wanted.length > 0; round += 1)
      try {
        const items = await fetchMany(p, wanted, withMeta)
        for (const [i, key] of wanted.entries()) {
          const item = items[i]
          if (item != null) found.set(key, item)
        }
        break
      }
      catch (e) {
        const error = normalizeError(e, p.name)
        const named = new Map(error.failures?.map(f => [f.key, normalizeError(f.error, p.name)]))
        const rest = wanted.filter(key => !named.has(key))
        if (round === 1 && rest.length === wanted.length) copies.error = error
        for (const key of wanted) if (named.has(key)) failed.set(key, named.get(key)!)
        if (rest.length === wanted.length || round === READ_ROUNDS) {
          for (const key of rest) failed.set(key, error)
          break
        }
        wanted = rest
      }

    for (const [key, entry] of waiting)
      if (entry.value != null) (resolve == null ? found : queued).set(key, itemOf(entry))

    if (codec != null)
      await Promise.all([found, queued].flatMap(items => [...items].map(async ([key, item]) => {
        try {
          items.set(key, await decodeItem(key, item))
        }
        catch (e) {
          // Another provider may have a good copy.
          items.delete(key)
          failed.set(key, normalizeError(e, p.name))
        }
      })))
    return copies
  }

  /**
   * Ends a batched read of which `failures` could not be answered, by any
   * provider. Null means that the key does not exist, as in `getItem`, so a
   * read that cannot tell rejects: with the keys it is about, or as a whole
   * when there is no answer at all, not even a value that waits in the queue.
   */
  function concludeRead(asked: Copies[], failures: BatchFailure[], answered: number): void {
    if (asked.length === 0) throw noneAvailable()
    if (failures.length > 0)
      throw answered === 0 && asked.every(({ error }) => error != null)
        ? asked[asked.length - 1].error!
        : batchError(failures)
    for (const { error, failed } of asked)
      if (error == null) reportHidden([...failed].map(([key, e]) => ({ key, error: e })))
      else if (!isPassing(error)) reportError(error)
  }

  /** Why nobody can say that the key does not exist, in the words of the provider asked last. */
  function doubtAbout(key: string, asked: Copies[]): CloudSyncError | undefined {
    let doubt: CloudSyncError | undefined
    for (const { failed } of asked) doubt = failed.get(key) ?? doubt
    return doubt
  }

  /**
   * Reports what kept a provider from giving its copies of some keys, when
   * another one has answered for them: the caller sees nothing of it, and the
   * answer may be an older one.
   */
  function reportHidden(failures: BatchFailure[]): void {
    const lasting = failures.filter(({ error }) => !isPassing(error))
    if (lasting.length > 0) reportError(lasting.length === 1 ? lasting[0].error : batchError(lasting))
  }

  /** Being offline or throttled is what the other providers are there for, and would be reported with every read. */
  function isPassing(e: CloudSyncError): boolean {
    return isRetryable(e) || isCancelled(e)
  }

  /**
   * The keys of every reachable provider, and the failures of those that could
   * not list theirs.
   *
   * The provider a key moves to can have answered before the key got there, and
   * the one it leaves after it was gone. While one has moved that is in neither
   * answer, all are asked again.
   */
  async function listKeys(session: Session): Promise<{ keys: string[]; errors: CloudSyncError[] }> {
    const keys = new Set<string>()
    for (;;) {
      const before = new Map(moves)
      const { listed, errors } = await listOnce(session)
      assertSameUser(session)
      for (const key of listed) keys.add(key)
      if ([...moves].some(([key, n]) => n !== before.get(key) && !keys.has(key))) continue
      for (const e of errors) reportError(e)
      return { keys: [...keys], errors }
    }
  }

  /** Rejects when no provider could say what it has. */
  async function listOnce(session: Session): Promise<{ listed: string[]; errors: CloudSyncError[] }> {
    const targets = await allAvailable(session)
    const errors: CloudSyncError[] = []
    const listings = await Promise.all(targets.map(async (p) => {
      // The queue first. What is taken from there to the provider meanwhile may
      // be missing in the listing, and would be in neither the other way round.
      const queued = await queuedFor(p)
      let keys: string[] = []
      try {
        keys = await run(p, () => p.getAllKeys())
        for (const key of keys) if (!accepts(p, key)) listedAnyway.add(pairId(p.name, key))
      }
      catch (e) {
        errors.push(normalizeError(e, p.name))
      }
      return withQueued(keys, queued)
    }))
    if (errors.length < targets.length) return { listed: listings.flat(), errors }
    for (const e of errors) reportError(e)
    throw errors[0] ?? noneAvailable()
  }

  /** The keys a provider will have once it has been sent what is queued for it. */
  function withQueued(keys: string[], queued: Map<string, OutboxEntry>): string[] {
    if (queued.size === 0) return keys
    return [...new Set([...keys, ...queued.keys()])].filter(key => queued.get(key)?.value !== null)
  }

  // ---------------------------------------------------------------- writes

  /** Sends items to one provider, batched when it can. All are sets, or all are deletes. */
  async function send(p: CloudProvider, items: WriteItem[]): Promise<void> {
    const deletes = items[0].value == null
    const sendOne = ({ key, value }: WriteItem): Promise<void> =>
      run(p, () => (value == null ? p.removeItem(key) : p.setItem(key, value)))

    if (items.length === 1) await sendOne(items[0])
    else if (deletes && p.multiRemove != null) await run(p, () => p.multiRemove!(items.map(i => i.key)))
    else if (!deletes && p.multiSet != null) await run(p, () => p.multiSet!(items.map(i => [i.key, i.value!])))
    else await writeEach(items, i => i.key, sendOne, p.name)
  }

  /** Whether many keys take the provider a request each, with a batch or without. */
  function needsRequestPerKey(p: CloudProvider, deletes: boolean): boolean {
    return p.requestPerKey === true || (deletes ? p.multiRemove : p.multiSet) == null
  }

  /**
   * One destination's share of a write, under that destination's lock. Never
   * rejects: each key comes back as stored, queued, or refused with an error.
   */
  async function deliver(target: CloudProvider, items: WriteItem[], session: Session): Promise<Outcome[]> {
    if (items.length === 0) return []
    askWhose(target, session)
    const keys = items.map(i => i.key)

    return await withKeys(target.name, keys, async () => {
      if (isOver(session, target.name)) {
        const error = accountSwitched(target.name)
        return items.map(() => ({ status: 'refused' as const, error }))
      }
      try {
        await send(target, items)
        if (items[0].value != null) fullSince.delete(target.name)
        const outcomes = items.map(() => DONE)
        noteOutcomes(items, target.name, outcomes, session)
        return outcomes
      }
      catch (e) {
        const whole = normalizeError(e, target.name)
        const failed = failuresOf(whole, target.name)
        const isNobodys = await isLeftWithout(target, failed == null ? [whole] : [...failed.values()], session)
        // Checked again: a write that outlived an account switch belongs to the
        // previous user, so it must not wait in the new one's queue.
        const isLate = isOver(session, target.name)
        const mayQueue = useOutbox && !isNobodys
        const outcomes = keys.map((key): Outcome => {
          const own = failed == null ? whole : failed.get(key)
          const error = isLate && isRetryable(own) ? accountSwitched(target.name) : own
          noteFull(target.name, error)
          if (error == null) return DONE
          if (isSignedOut(error)) session.away.add(target.name)
          return { status: mayQueue && isRetryable(error) ? 'queued' : 'refused', error }
        })
        noteOutcomes(items, target.name, outcomes, session)
        return outcomes
      }
    })
  }

  /**
   * Whether nobody can say now whose this write is, though somebody has signed
   * in since it was made. If nobody could later either, it would count as theirs
   * in the queue.
   */
  async function isLeftWithout(target: CloudProvider, errors: CloudSyncError[], session: Session): Promise<boolean> {
    if (!errors.some(isOvertaken) || !madeAt.has(target) || session.onRecord[target.name] != null) return false
    return named(await accountOf(target)) == null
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
   * Gives the errors of those that are still there and stay, by pair.
   */
  async function evictWhereTooLarge(
    targets: CloudProvider[],
    items: WriteItem[],
    session: Session
  ): Promise<ErrorsBy> {
    const left = new Map<string, CloudSyncError>()
    await fromLast(targets, async (target) => {
      const keys = items.filter(i => i.value != null && !canHold(target, i.value)).map(i => i.key)
      const outcomes = await evict(target, keys, session)
      keys.forEach((key, i) => {
        if (staysReadable(outcomes[i])) left.set(pairId(target.name, key), outcomes[i].error!)
      })
    })
    return left
  }

  /**
   * Whether reads go on finding what a provider had of a key before a write that
   * went like this. A cancelled one was given up because of who is there now.
   */
  function staysReadable({ status, error }: Outcome): boolean {
    return status === 'refused' && !isCancelled(error) && goesOnShowing(error!)
  }

  /**
   * What keeps a value that was saved from being read: a provider that reads
   * come to before any that has it (`homes`) still has an older copy (`left`),
   * and nothing in the queue is going to change that. A resolver sees them both.
   */
  function hiddenBy(key: string, homes: ReadonlySet<string>, left: ErrorsBy): CloudSyncError | undefined {
    if (resolveValue != null) return undefined
    const ids = options.providers.map(name => pairId(name, key))
    const first = ids.findIndex(id => homes.has(id))
    return ids.slice(0, Math.max(first, 0)).map(id => left.get(id)).find(error => error != null)
  }

  /**
   * Removes something at several providers. The preferred one is the last in
   * `failover`: the others can have older copies, of a value that was larger
   * once for example, and reads would come to those as soon as it has none. In
   * `mirror` they all have the same.
   */
  async function fromLast(targets: CloudProvider[], remove: (p: CloudProvider) => Promise<unknown>): Promise<void> {
    if (writeMode === 'mirror') await Promise.all(targets.map(remove))
    else for (const target of [...targets].reverse()) await remove(target)
  }

  /**
   * Removes a provider's copies of values that are stored elsewhere by now.
   *
   * Best effort: a retryable failure is queued, anything else is reported. The
   * value itself did land somewhere. Where its user has gone, the copy is
   * still to be removed when they are back, see {@link hasLeft}.
   */
  async function evict(target: CloudProvider, keys: string[], session: Session): Promise<Outcome[]> {
    bump(moves, keys)
    const outcomes = await deliver(target, keys.map(key => ({ key, value: null })), session)
    reportOutcomes(outcomes)
    await queueTurnedAway(target, keys, outcomes, session, hasLeft)
    return outcomes
  }

  /** Whether an error says that the user of a write has signed out, or that somebody else is there by now. */
  function hasLeft(e: CloudSyncError): boolean {
    return isSignedOut(e) || isCancelled(e)
  }

  /**
   * Whether a value the provider turned down leaves an older copy there which
   * reads would go on giving. A provider that is full takes nothing new, but
   * still has what it had. That has to go once the value is stored elsewhere.
   *
   * Not with a resolver. It weighs the copies, and another device may reach
   * this one only.
   */
  function leavesOldCopy(e: CloudSyncError): boolean {
    return resolveValue == null && isTurnedDown(e.code)
  }

  /** {@link evictWhereTooLarge} at every provider, for values that another one has now. */
  async function evictElsewhere(items: WriteItem[], session: Session): Promise<ErrorsBy> {
    if (!items.some(isLarge)) return new Map()
    const present = await allAvailable(session)
    const left = await evictWhereTooLarge(present, items, session)
    await queueEvictions(present, items, session)
    return left
  }

  /**
   * {@link evictWhereTooLarge} for values that had to wait for their provider
   * until now. Somebody else may be signed in to the others by this time, so
   * only the older copies of whoever saved them go. Those of somebody who is
   * away, or cannot be named at this moment, do so later.
   */
  async function evictOlderCopies(delivered: OutboxEntry[], session: Session): Promise<void> {
    await Promise.all(options.providers.map(async (name) => {
      const outgrown = delivered.filter(e => outgrows(e.value, name))
      if (outgrown.length === 0) return
      const p = session.at(name)
      const isThere = await session.isThere(name)
      const areOlder = await Promise.all(outgrown.map(e => hasOlderCopy(p, e)))
      const older = outgrown.filter((_, i) => isThere && areOlder[i] === true)
      await evict(p, older.map(e => e.key), session)

      const later = new Map<Session, string[]>()
      for (const [i, e] of outgrown.entries()) {
        if (older.includes(e) || areOlder[i] === false || queuedEntry(name, e.key) != null) continue
        const writer = originOf(e) ?? session
        later.set(writer, [...later.get(writer) ?? [], e.key])
      }
      for (const [writer, keys] of later) await queueRemovalsAt(name, keys, writer, ErrorCode.NOT_SIGNED_IN)
    }))
  }

  /** {@link evictWhereTooLarge} for the providers that are signed out right now. */
  function queueEvictions(present: CloudProvider[], items: WriteItem[], session: Session): Promise<void> {
    return queueRemovals(present, session, name => items.filter(i => outgrows(i.value, name)).map(i => i.key))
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
   * Gives an error for each key whose write was refused and is not on its way to
   * any other destination either - silence there would be the false success this
   * package exists to avoid. So it does when the write waits only for a user who
   * has left since, as it is given up then. And when reads will not go by it: a
   * destination refused a removal and goes on showing the key, or refused a
   * value that another one took, see {@link hiddenBy}.
   *
   * One where somebody else has signed in meanwhile shows them their own. What
   * was left to do there for this user waits until they are back, or the app
   * hears that it is dropped.
   *
   * The provider and key pairs in `spared` have something newer by now, stored
   * or queued, which stays.
   */
  async function writeMany(
    targets: CloudProvider[],
    items: WriteItem[],
    session: Session,
    spared: ReadonlySet<string> = new Set()
  ): Promise<ErrorsBy> {
    // Nowhere to delete from is a failed delete too, not a completed one.
    if (targets.length === 0) throw noneAvailable()
    for (const { value } of items) if (value != null) assertFitsSomewhere(targets, value)

    const stored = new Set<string>()
    /** Where a write waits in the queue, by key. */
    const waiting = new Map<string, ProviderName[]>()
    const isQueued = (key: string): boolean => waiting.get(key)?.some(name => !isOver(session, name)) === true
    const isAccepted = (key: string): boolean =>
      stored.has(key) || isQueued(key) || options.providers.some(name => spared.has(pairId(name, key)))
    /** Provider and key pairs that took the write, or have it queued, or are to be left alone. */
    const handled = new Set(spared)
    const refused = new Map<string, CloudSyncError>()
    /** Removed at some providers maybe, but not where this error came from. */
    const stillShown = new Map<string, CloudSyncError>()
    /** The provider and key pairs that have the value, or are to get it from the queue. */
    const homes = new Set<string>()
    /** Those that still have what there was before it, and why. */
    const behind = new Map<string, CloudSyncError>()
    /** The keys a provider turned the new value of down, and may have an older one for. */
    const outdated: { target: CloudProvider; errors: Map<string, CloudSyncError> }[] = []
    /** What each target answered for the removals it was sent, and which of its errors say that the user is away. */
    const removals: { target: CloudProvider; keys: string[]; outcomes: Outcome[]; isAway: typeof isSignedOut }[] = []
    /** The values that could not go to a target any more, with somebody else there. */
    const leftOver: { target: CloudProvider; items: WriteItem[] }[] = []

    async function at(target: CloudProvider): Promise<void> {
      const mine = items.filter(i => !spared.has(pairId(target.name, i.key))
        && (i.value == null ? accepts(target, i.key) : canHold(target, i.value)))
      const outcomes = await deliver(target, mine, session)
      const isOvertaken = ({ error }: Outcome): boolean => error != null && isCancelled(error)
      const isGone = outcomes.some(isOvertaken) && await isTaken(target.name, session)
      if (mine.length > 0 && mine[0].value == null)
        removals.push({ target, keys: mine.map(i => i.key), outcomes, isAway: isGone ? hasLeft : isSignedOut })
      else if (isGone)
        leftOver.push({ target, items: mine.filter((_, i) => isOvertaken(outcomes[i])) })
      mine.forEach(({ key, value }, i) => {
        const { status, error } = outcomes[i]
        const pair = pairId(target.name, key)
        if (status !== 'refused') handled.add(pair)
        if (status !== 'refused') homes.add(pair)
        else if (staysReadable(outcomes[i])) behind.set(pair, error!)
        if (status === 'done') stored.add(key)
        else if (status === 'queued') waiting.set(key, [...waiting.get(key) ?? [], target.name])
        else if (!refused.has(key)) refused.set(key, error!)
        if (status === 'refused' && value == null && goesOnShowing(error!) && !(isGone && isOvertaken(outcomes[i])))
          stillShown.set(key, error!)
      })
      const errors = new Map(mine.flatMap(({ key, value }, i) => {
        const { status, error } = outcomes[i]
        return value != null && status === 'refused' && leavesOldCopy(error!) ? [[key, error!]] : []
      }))
      if (errors.size > 0) outdated.push({ target, errors })
      reportOutcomes(outcomes)
    }

    // The preferred provider first: if the process dies part way, the copy that
    // landed is the one reads reach first. The rest have no order to keep.
    const [preferred, ...others] = targets
    if (items[0].value != null) {
      await at(preferred)
      await Promise.all(others.map(at))
    }
    else {
      await fromLast(targets, at)
    }

    // Only once a value has a home somewhere: dropping the old copy first would
    // open a window in which the key exists nowhere.
    const tooSmall = await evictWhereTooLarge(targets, items.filter(i => stored.has(i.key)), session)
    for (const [pair, error] of tooSmall) behind.set(pair, error)
    await Promise.all(outdated.map(async ({ target, errors }) => {
      const keys = [...errors.keys()].filter(key => stored.has(key))
      const outcomes = await evict(target, keys, session)
      keys.forEach((key, i) => {
        if (outcomes[i].status !== 'refused') handled.add(pairId(target.name, key))
        if (!staysReadable(outcomes[i])) behind.delete(pairId(target.name, key))
      })
      // Stored nowhere yet, only queued for another destination. The older copy
      // stays until then, and reads go by the queue instead.
      const open = items.filter(({ key }) => errors.has(key) && !stored.has(key) && isQueued(key))
      enqueue(open, target.name, session, key => ({ code: errors.get(key)!.code, waitMs: TURNED_DOWN_PAUSE_MS }))
      for (const { key } of open) {
        handled.add(pairId(target.name, key))
        homes.add(pairId(target.name, key))
      }
    }))
    for (const { target, items } of leftOver) {
      const accepted = items.filter(i => isAccepted(i.key))
      enqueue(accepted, target.name, session, () => ({ code: ErrorCode.CANCELLED }))
      for (const { key } of accepted) handled.add(pairId(target.name, key))
    }
    settleOutdone(items.map(i => i.key), session)
    await supersede(
      items.filter(i => isAccepted(i.key)),
      stored,
      (provider, key) => handled.has(pairId(provider, key)),
      session
    )
    const landed = items.filter(i => isAccepted(i.key))
    await queueRemovals(targets, session, name =>
      landed.filter(i => i.value == null && !spared.has(pairId(name, i.key))).map(i => i.key))
    await queueEvictions(targets, landed.filter(i => stored.has(i.key)), session)
    for (const { target, keys, outcomes, isAway } of removals) {
      // A key that no provider removes is rejected below instead, so the caller
      // hears that it is still there.
      const removed = keys.map((_, i) => i).filter(i => isAccepted(keys[i]))
      await queueTurnedAway(target, removed.map(i => keys[i]), removed.map(i => outcomes[i]), session, isAway)
    }

    const failures = new Map<string, CloudSyncError>()
    for (const { key, value } of items) {
      const [left] = waiting.get(key) ?? []
      const given = refused.get(key) ?? (left == null ? undefined : accountSwitched(left))
      const shown = value == null ? stillShown.get(key) : hiddenBy(key, homes, behind)
      const error = shown ?? (isAccepted(key) ? undefined : given)
      if (error != null) failures.set(key, error)
    }
    return failures
  }

  /**
   * Ends a write of these keys. What has kept all of them from going through,
   * and is the same for all, is about the call: then no key is named.
   */
  function concludeWrite(keys: string[], errors: ErrorsBy): void {
    const failures = keys.flatMap((key): BatchFailure[] => {
      const error = errors.get(key)
      return error == null ? [] : [{ key, error }]
    })
    if (failures.length === 0) return
    const [{ error: first }] = failures
    const isSame = ({ error: e }: BatchFailure): boolean =>
      e.code === first.code && e.message === first.message && e.provider === first.provider
    throw failures.length === keys.length && failures.every(isSame) ? first : batchError(failures)
  }

  /** `failover`: each value goes to the one provider picked for its size. Gives an error for each that did not. */
  async function writeRouted(items: WriteItem[], session: Session): Promise<ErrorsBy> {
    const preferred = await primary(session)
    const routes = new Map<CloudProvider, WriteItem[]>()
    // Every route is settled before anything is sent, so a value that fits
    // nowhere rejects without half the batch having been written.
    for (const item of items) {
      const target = await providerForSize(item.value!, preferred, session)
      const route = routes.get(target)
      if (route == null) routes.set(target, [item])
      else route.push(item)
    }

    const failures = new Map<string, CloudSyncError>()
    const waiting: { name: ProviderName; key: string }[] = []

    await Promise.all([...routes].map(async ([target, mine]) => {
      const outcomes = await deliver(target, mine, session)
      const accepted = outcomes.filter(o => o.status !== 'refused')
      reportOutcomes(accepted)
      mine.forEach(({ key }, i) => {
        const { status, error } = outcomes[i]
        if (status === 'refused') failures.set(key, error!)
        else if (status === 'queued') waiting.push({ name: target.name, key })
      })

      // Tiering routed these past other providers, which may still hold an older,
      // smaller copy - and reads can reach those first. Without this, a value
      // that grows past `kvMaxBytes` reads back stale forever.
      const done = mine.filter((_, i) => outcomes[i].status === 'done')
      const left = await evictElsewhere(done, session)
      for (const { key } of done) {
        const error = hiddenBy(key, new Set([pairId(target.name, key)]), left)
        if (error != null) failures.set(key, error)
      }
      settleOutdone(mine.map(i => i.key), session)
      await supersede(
        mine.filter((_, i) => outcomes[i].status !== 'refused'),
        new Set(done.map(i => i.key)),
        provider => provider === target.name,
        session
      )
    }))

    // Given up since, with the rest of what waited for this user.
    for (const { name, key } of waiting) if (isOver(session, name)) failures.set(key, accountSwitched(name))
    return failures
  }

  /**
   * Writes the resolved value back to providers that disagreed, and to
   * reachable providers that were missing it entirely.
   *
   * A provider the winner no longer fits in has its stale copy removed instead
   * of being silently left holding it - see {@link evictWhereTooLarge}. Only once
   * another one has the winner: it can be merged from all the copies there are,
   * and is stored nowhere then until the repair has done so.
   *
   * What is queued has been weighed by the read:
   *
   *   - a queued value the winner beat is older news. It is dropped once the
   *     winner is stored, or the next flush would put it back on top;
   *   - one that won is left alone, and so is its provider: the outbox
   *     delivers it;
   *   - so is one the read did not go by, as nobody can tell whose it is;
   *   - a queued delete, at any provider, stops the repair: it would resurrect
   *     a value the user removed.
   *
   * A repair is only as good as the read behind it. When this device has
   * written the key since that read began, directly or by a flush, the winner
   * may be older than what is stored by now, so the repair is dropped. The same
   * goes when a queued value the read went by has been discarded. It holds the
   * key's store-wide lock, so a write issued while it runs lands after it.
   */
  async function repair(
    key: string,
    winner: string,
    answers: Answer[],
    snapshot: ReadSnapshot,
    mayCopy: boolean
  ): Promise<void> {
    const wentBy = answers.flatMap(({ entry }) => entry ?? [])
    let dropped = 0
    const overtaken = (): boolean =>
      snapshot.epoch !== accountEpoch
      || (writeCounts.get(key) ?? 0) !== snapshot.writes.get(key)
      || (flushCounts.get(key) ?? 0) !== snapshot.flushes.get(key)
      || stillQueued(wentBy).length + dropped < wentBy.length
    if (overtaken()) return
    // The user removed the key, and some provider has yet to hear of it. The
    // winner is the copy waiting there to be deleted. So it may be if nobody can
    // tell what is queued.
    if (!storage.isOpen() || readOutbox().some(e => e.key === key && e.value == null)) return

    const value = await encode(key, winner)
    let isStored = answers.some(({ stored }) => stored?.value === winner)
    const isQueued = answers.some(({ queued }) => queued?.value === winner)
    const bring = ({ provider, stored, entry }: Answer): Promise<void> => {
      const { name } = provider
      return withKeys(name, [key], async () => {
        try {
          if (overtaken()) return
          const queued = queuedEntry(name, key)
          if (queued != null && (entry == null || !sameEntry(queued, entry))) return

          if (mayCopy && stored?.value !== winner)
            if (canHold(provider, value)) {
              await run(provider, () => provider.setItem(key, value))
              isStored = true
            }
            else if (stored != null && isStored) {
              await run(provider, () => {
                bump(moves, [key])
                return provider.removeItem(key)
              })
            }

          if (queued == null || !(isStored || isQueued)) return
          // What the user had removed there before is still to go, unless it was just replaced.
          rewrite(new Map([[entryId(queued), mayCopy ? null : leftToRemove(queued)]]))
          dropped += 1
        }
        catch (e) {
          const error = normalizeError(e, name)
          noteFull(name, error)
          reportError(error)
        }
      })
    }

    const targets = outOfStep(key, winner, answers, mayCopy)
    const roomy = targets.filter(({ provider }) => canHold(provider, value))
    await Promise.all(roomy.map(bring))
    await Promise.all(targets.filter(target => !roomy.includes(target)).map(bring))
  }

  /**
   * Providers that have no room, and since when that is known. Reads would
   * otherwise try to repair every key there, each time, and fail each time.
   */
  const fullSince = new Map<ProviderName, number>()

  function noteFull(provider: ProviderName, error: CloudSyncError | undefined): void {
    if (error?.code === ErrorCode.QUOTA_EXCEEDED) fullSince.set(provider, Date.now())
  }

  function isFull(provider: ProviderName): boolean {
    return isRecent(fullSince.get(provider) ?? -Infinity, TURNED_DOWN_PAUSE_MS)
  }

  function queuedEntry(provider: ProviderName, key: string): OutboxEntry | undefined {
    return readOutbox().find(e => e.provider === provider && e.key === key)
  }

  /** What the store looked like when a read began - see {@link repair}. */
  interface ReadSnapshot {
    epoch: number
    writes: Map<string, number>
    flushes: Map<string, number>
  }

  function snapshotOf(keys: string[], { epoch }: Session): ReadSnapshot {
    return {
      epoch,
      writes: new Map(keys.map(k => [k, writeCounts.get(k) ?? 0])),
      flushes: new Map(keys.map(k => [k, flushCounts.get(k) ?? 0])),
    }
  }

  /**
   * The providers with something to repair: they were read, and hold something
   * else than the winner, or are about to be sent something else.
   */
  function outOfStep(key: string, winner: string, answers: Answer[], mayCopy: boolean): Answer[] {
    return answers.filter(({ provider, stored, queued }) =>
      stored !== undefined && queued?.value !== winner && !isFull(provider.name)
      && ((mayCopy && stored?.value !== winner) || queuedEntry(provider.name, key) != null))
  }

  /**
   * Whether the winner may be copied to the others.
   *
   * The server dates a copy anew. To a resolver that goes by those dates it is
   * the newest from then on, which it must not become while a provider that
   * could not be asked may have a newer value. One that gives no dates has none
   * that would win.
   */
  function mayCopyWinner(resolve: ResolveFn, answers: Answer[]): boolean {
    if (resolve.usesModifiedAt === false) return true
    return options.providers.every((name) => {
      const p = resolveProvider(name)
      const hasDates = p.getItemWithMeta != null || p.multiGetWithMeta != null
      return !hasDates || answers.some(({ provider, error }) => provider.name === name && error == null)
    })
  }

  /** What the app's resolver says. A mistake in it is an error of this read, not "no such key". */
  function pickWinner(resolve: ResolveFn, candidates: ResolveCandidate[]): string | null {
    let winner: unknown
    try {
      winner = resolve(candidates)
    }
    catch (e) {
      throw normalizeError(e)
    }
    if (winner === null || typeof winner === 'string') return winner
    throw new CloudSyncError(
      ErrorCode.UNKNOWN,
      `[RNCloudSync] resolve must give a string or null, but gave ${kindOf(winner)}.`
    )
  }

  /**
   * Resolves what the providers have of a key and, if configured, starts read
   * repair. A resolver gets the candidates in preference order. A value that
   * is still queued for a provider comes right before the copy it is to replace.
   */
  function settle(resolve: ResolveFn, key: string, answers: Answer[], snapshot: ReadSnapshot): string | null {
    const winner = pickWinner(resolve, answers.flatMap(({ provider, queued, stored }) =>
      [queued, stored].flatMap(item => (item == null ? [] : [{ provider: provider.name, ...item }]))))
    if (winner == null) return null

    // Best-effort convergence. Never fails the read - the caller already has
    // the right answer, and a failed repair only costs another resolve later.
    const mayCopy = mayCopyWinner(resolve, answers)
    const targets = repairOnRead ? outOfStep(key, winner, answers, mayCopy) : []
    if (targets.length > 0) {
      const start = (): Promise<void> =>
        withKeys(WHOLE_STORE, [key], () => repair(key, winner, answers, snapshot, mayCopy))
      // One that has to wait has not taken the key yet: a save made meanwhile goes ahead.
      const isCostly = targets.some(({ provider }) => needsRequestPerKey(provider, false))
      void operation(() => (isCostly ? aFewRepairs(start) : start())).catch((e: unknown) => {
        reportError(normalizeError(e))
      })
    }

    return winner
  }

  /** For repairs where every key takes a request: a listing can find hundreds of them to be made. */
  const aFewRepairs = createLimiter(WRITE_CONCURRENCY)

  // ---------------------------------------------------------------- events

  const remoteListeners = new Set<(e: RemoteChangeEvent) => void>()
  const accountListeners = new Set<(e: AccountChangeEvent) => void>()
  let remoteSubscriptions: Unsubscribe[] | null = null
  let accountSubscriptions: Unsubscribe[] | null = null
  let disposed = false
  let flushing: Promise<FlushResult> | null = null

  /**
   * Subscribes to one kind of event on every configured provider. One that
   * cannot do it, for want of its native module for example, does not keep the
   * others from working. An unregistered one is reported loudly by every other
   * path.
   */
  function subscribeAll(
    subscribe: (p: CloudProvider) => Unsubscribe | undefined,
    onFailure?: (p: CloudProvider) => void
  ): Unsubscribe[] {
    return options.providers.filter(isRegistered).flatMap((name) => {
      const p = resolveProvider(name)
      try {
        const unsubscribe = subscribe(p)
        return unsubscribe == null ? [] : [() => notify(unsubscribe)]
      }
      catch (e) {
        onFailure?.(p)
        reportError(normalizeError(e, name))
        return []
      }
    })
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

  /** Operations running now, and what goes on after one: repairs, and account lookups. */
  let running = 0

  /**
   * Runs one operation of the store, which has to hear of an account switch
   * from its beginning to its end, also when the store is disposed meanwhile.
   * `fn` is called at once: whose data it is about is decided there.
   */
  async function operation<T>(fn: () => Promise<T>): Promise<T> {
    running += 1
    try {
      followAccountChanges()
      openStorage()
      return await fn()
    }
    finally {
      running -= 1
      // Only something that runs has remembered any of these to compare it with.
      if (running === 0) for (const counts of [moves, writeCounts, flushCounts]) counts.clear()
      releaseAccountChanges()
    }
  }

  /**
   * Account events are followed from the first operation on, listeners or not:
   * the store has to empty its queue on an account switch even in an app that
   * never asked to hear about one.
   */
  function followAccountChanges(): void {
    if (accountSubscriptions != null) return
    followedSince = Date.now()
    accountSubscriptions = subscribeToAccountChanges()
  }

  /**
   * After `dispose`, account changes are followed only while something needs
   * them. When nothing does, what is known about who is signed in has to go
   * too: nobody will tell when it stops being true. So has a removal kept for
   * this run only. It was the current user's as long as no switch was reported.
   */
  function releaseAccountChanges(): void {
    if (!disposed || running > 0 || accountListeners.size > 0 || accountSubscriptions == null) return
    for (const un of accountSubscriptions) un()
    accountSubscriptions = null
    // Not a switch, but answers that are still on their way count no more.
    noteSwitch(options.providers)
    seenAccounts = new Map()
    seenAvailable.clear()
    accountLookups.clear()
    invalidateAvailability()

    drop(readOutbox().filter(e => e.sessionOnly), 'accountChanged')
  }

  function subscribeToAccountChanges(): Unsubscribe[] {
    unheard.clear()
    return subscribeAll(p => p.onAccountChange?.((e) => {
      // Whatever the duplicate check says: each provider answers for its own writes.
      if (e.status === 'noAccount') {
        signedIn.delete(p.name)
        dropUnclaimed(p)
      }
      const repeated = isDuplicateAccountEvent(e, p.name)
      if (!repeated) handleAccountChange(e, p.name)
      if (e.identityChanged) forgetAccount(p)
      if (!repeated) tellAccountListeners(e)
    }), p => unheard.add(p))
  }

  /**
   * Collapses the same account event arriving from several providers at once.
   *
   * On Apple platforms `icloudKV`, `cloudKit` and `cloudKitEncrypted` all pass
   * on that another iCloud user signed in, whichever of them the system told,
   * each under its own provider name - correctly, because it matters to all of
   * them. The consequence is that a store configured with several of them
   * delivers one system event to app listeners more than once. What any other
   * provider reports is news of its own.
   *
   * Deduplicated on the event's content over a short window: the providers emit
   * one right after the other, so what looks identical that soon after is the
   * same underlying notification. Unless it says once more, from the same
   * provider, that another user signed in. A provider reports each of them once,
   * so somebody else is there by now.
   *
   * Another user is one event whatever status each provider attaches to it: the
   * key-value store can be signed out where CloudKit is available.
   */
  const ACCOUNT_EVENT_DEDUPE_MS = 250
  let lastAccountEvent: { key: string; at: number; from: Set<ProviderName> } | null = null

  function isDuplicateAccountEvent(e: AccountChangeEvent, provider: ProviderName): boolean {
    if (!APPLE_PROVIDERS.has(provider)) return false
    const key = e.identityChanged ? 'identity' : e.status
    const last = lastAccountEvent
    const isNext = e.identityChanged && last?.from.has(provider) === true
    if (last?.key === key && isRecent(last.at, ACCOUNT_EVENT_DEDUPE_MS) && !isNext) {
      last.at = Date.now()
      last.from.add(provider)
      return true
    }
    lastAccountEvent = { key, at: Date.now(), from: new Set([provider]) }
    return false
  }

  /**
   * The store's own reaction to an account event.
   *
   * Another iCloud user is signed in now, say, so three pieces of state belong
   * to somebody who is no longer here: memoised availability, whatever the
   * providers cached, and the outbox. Queued writes are the dangerous one: a
   * flush would write the previous user's data into the new user's account.
   *
   * A provider whose user is somebody else's business keeps its queue. An iCloud
   * account says nothing about the Google account, and a flush asks before it
   * sends.
   */
  function handleAccountChange(e: AccountChangeEvent, provider: ProviderName): void {
    invalidateAvailability()
    if (!e.identityChanged) return
    const isConcerned = (name: ProviderName): boolean => concerns(provider, name)
    noteSeveral()
    noteSwitch(options.providers.filter(isConcerned))
    fullSince.clear()
    forgetSignIns(isConcerned)
    seenAccounts = new Map([...seenAccounts].filter(([name]) => !isConcerned(name)))
    users.next(seenAccounts)
    seenAvailable.clear()
    accountLookups.clear()
    // The accounts on record stay: `forgetAccount` takes care of each provider
    // that reported the change, and another provider's user is who they were.
    // Those that have reported it cannot say any more whose an earlier write is.
    const since = (claim: Claim): Claim => ({
      ...claim,
      from: claim.from.filter(({ name }) => !isConcerned(name)),
      replaced: claim.replaced.map(r => ({ ...r, claim: r.claim && since(r.claim) })),
    })
    const unknown = new Map<string, null>()
    const lost: OutboxEntry[] = []
    for (const e of readOutbox()) {
      const claim = claimOf(e)
      if (claim == null) continue
      const now = since(claim)
      if (now.from.length > 0) claims.set(entryId(e), now)
      else if (e.accountId != null || !isAssumed(e)) claims.delete(entryId(e))
      else if (e.value == null) unknown.set(entryId(e), null)
      else lost.push(e)
    }
    rewrite(unknown)
    drop(lost, 'accountChanged')

    for (const name of options.providers)
      try {
        resolveProvider(name).clearCaches?.()
      }
      catch {
        // Nothing to clear on a provider that will not resolve.
      }

    // Whose the others are is not known yet. Where nobody is named, they were for the user before.
    const isLost = (e: OutboxEntry): boolean =>
      isConcerned(e.provider) && (isNameless(e.provider) || !isAssumed(e))
    drop(readOutbox().filter(isLost), 'accountChanged')
  }

  /**
   * Records that a provider's user changed and has no name yet. What the new
   * user queues before the provider names them is then not handed to whoever
   * is named first after a restart, who may be the previous user again.
   */
  function forgetAccount(p: CloudProvider): void {
    const accounts = readAccounts()
    const { [p.name]: before = NEVER_NAMED } = accounts
    const now = before === NEVER_NAMED ? NEVER_NAMED : UNNAMED
    if (p.getAccountId == null || accounts[p.name] === now) return
    storage.set(ACCOUNTS_KEY, JSON.stringify({ ...accounts, [p.name]: now }))
  }

  /**
   * Drops what is stored for a provider that has just signed out without an
   * account to its name. Nobody could tell later whose it was, and the next one
   * to sign in may be somebody else, also while the app is not running. Writes
   * that name their account wait: a flush checks it.
   *
   * Only for a provider that can name accounts at all. For one that cannot,
   * every write is like that, and only an identity change empties its queue.
   */
  function dropUnclaimed(p: CloudProvider): void {
    if (p.getAccountId == null) return
    drop(readOutbox().filter(e => e.provider === p.name && e.accountId == null && !isMemoryOnly(e)), 'accountChanged')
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
  async function readAcross(key: string): Promise<Reading> {
    const session = beginRead()
    for (;;) {
      const before = moves.get(key)
      const reading = await lookAcross(key, session)
      assertSameUser(session)
      if (moves.get(key) === before) return reading
    }
  }

  interface Reading {
    found: boolean
    value: string | null
    reachedAny: boolean
  }

  async function lookAcross(key: string, session: Session): Promise<Reading> {
    const errors: CloudSyncError[] = []
    const hidden = (): void => reportHidden(errors.map(error => ({ key, error })))
    let reachedAny = false

    // No resolver: first non-null wins and we stop looking. Cheap, and right
    // when only one population of devices ever writes.
    if (resolveValue == null) {
      for (const name of options.providers) {
        const p = session.at(name)
        try {
          if (!(await session.isThere(name))) continue
          const value = await readOne(p, key, session)
          reachedAny = true
          if (value == null) continue
          hidden()
          return { found: true, value, reachedAny }
        }
        catch (e) {
          errors.push(normalizeError(e, p.name))
        }
      }
      if (errors.length > 0) throw errors[errors.length - 1]
      return { found: false, value: null, reachedAny }
    }

    // With a resolver: consult every available provider, because the first one
    // holding a value is not necessarily holding the newest. This is what makes
    // sync work in both directions across a mixed fleet.
    const snapshot = snapshotOf([key], session)
    const withMeta = resolveValue.usesModifiedAt !== false
    // A provider whose copy could not be read has no `stored` and is not a target
    // for the repair. It was once: a passing network failure was enough to have
    // whatever it held overwritten with another provider's value, and if the copy
    // nobody could read was the newer one, that silently destroyed it.
    const answers = (await Promise.all(options.providers.map(async (name) => {
      const p = session.at(name)
      return (await session.isThere(name)) ? await answerOf(p, key, withMeta, session) : null
    }))).filter((answer): answer is Answer => answer != null)
    for (const { error } of answers) if (error != null) errors.push(error)

    if (!answers.some(({ stored, queued }) => stored != null || queued != null)) {
      if (errors.length > 0) throw errors[errors.length - 1]
      return { found: false, value: null, reachedAny: answers.length > 0 }
    }

    const winner = settle(resolveValue, key, answers, snapshot)
    hidden()
    return { found: winner != null, value: winner, reachedAny: true }
  }

  /**
   * Batched read without a resolver: each provider is asked only for the keys
   * still unanswered, so a second one is consulted for the tail rather than for
   * everything.
   */
  async function readFirst(keys: string[], session: Session): Promise<Map<string, string>> {
    const answers = new Map<string, string>()
    const asked: Copies[] = []
    let outstanding = keys

    for (const name of options.providers) {
      if (outstanding.length === 0) break
      if (!(await session.isThere(name))) continue
      const copies = await readCopies(session.at(name), outstanding, session)
      asked.push(copies)
      for (const [key, { value }] of copies.found) answers.set(key, value)
      outstanding = outstanding.filter(key => !answers.has(key))
    }

    const failures: BatchFailure[] = []
    for (const key of outstanding) {
      const error = doubtAbout(key, asked)
      if (error != null) failures.push({ key, error })
    }
    concludeRead(asked, failures, answers.size)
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
    keys: string[],
    session: Session
  ): Promise<Map<string, string | null>> {
    const snapshot = snapshotOf(keys, session)
    const asked = (await Promise.all(options.providers.map(async (name) => {
      const p = session.at(name)
      return (await session.isThere(name)) ? await readCopies(p, keys, session, resolve) : null
    }))).filter((copies): copies is Copies => copies != null)

    const answers = new Map<string, string | null>()
    const failures: BatchFailure[] = []
    for (const key of keys) {
      const here = asked.map(({ provider, waiting, outgrown, found, queued, failed }): Answer => ({
        provider,
        // Only a copy that was read is a repair target - see `lookAcross`.
        stored: failed.has(key) || outgrown.has(key) || !accepts(provider, key) ? undefined : found.get(key) ?? null,
        queued: queued.get(key),
        entry: waiting.get(key),
        error: failed.get(key),
      }))
      if (!here.some(({ stored, queued }) => stored != null || queued != null)) {
        const error = doubtAbout(key, asked)
        if (error != null) failures.push({ key, error })
        continue
      }
      try {
        answers.set(key, settle(resolve, key, here, snapshot))
      }
      catch (e) {
        failures.push({ key, error: normalizeError(e) })
      }
    }
    concludeRead(asked, failures, answers.size)
    return answers
  }

  // ------------------------------------------------------------------ API

  /** `multiGet` without the key check, for keys that came from a listing. */
  async function readMany(
    keys: string[],
    session = beginRead()
  ): Promise<[string, string | null][]> {
    const answers = new Map<string, string | null>()
    let open = [...new Set(keys)]
    while (open.length > 0) {
      const before = new Map(open.map(key => [key, moves.get(key)]))
      const found = resolveValue == null
        ? await readFirst(open, session)
        : await readResolved(resolveValue, open, session)
      assertSameUser(session)
      for (const key of open) answers.set(key, found.get(key) ?? null)
      open = open.filter(key => moves.get(key) !== before.get(key))
    }
    return keys.map(k => [k, answers.get(k) ?? null])
  }

  /**
   * For each `clear()` and `migrate()` that is running, the saves the app has
   * made since. Both can take a while, and what is saved meanwhile is newer
   * than what they have come to remove or to copy.
   */
  const laterSaves = new Set<Session[]>()

  async function amongSaves<T>(fn: (since: Session[]) => Promise<T>): Promise<T> {
    const since: Session[] = []
    laterSaves.add(since)
    try {
      return await fn(since)
    }
    finally {
      laterSaves.delete(since)
    }
  }

  /**
   * The provider and key pairs that these saves have got to, or still wait for
   * in the queue. One that was given up on has left there what there was before.
   */
  function reachedBy(saves: Session[]): Set<string> {
    const waiting = new Map(readOutbox().map(e => [entryId(e), e.enqueuedAt]))
    const pairs = saves.flatMap(({ reached }) => [...reached])
    return new Set(pairs.filter(([id, since]) => since == null || since === waiting.get(id)).map(([id]) => id))
  }

  /** These queued writes have got to their provider, see {@link reachedBy}. */
  function noteArrived(entries: OutboxEntry[]): void {
    for (const { reached } of [...laterSaves].flat())
      for (const e of entries) if (reached.get(entryId(e)) === e.enqueuedAt) reached.set(entryId(e), null)
  }

  /** A copy of what one of these saves has stored counts as stored by it too, see {@link reachedBy}. */
  function noteCopied(keys: string[], from: ProviderName, to: ProviderName): void {
    for (const session of [...laterSaves].flat()) {
      const own = reachedBy([session])
      for (const key of keys) if (own.has(pairId(from, key))) session.reached.set(pairId(to, key), null)
    }
  }

  /**
   * Notes with queued writes of this user that what they are to replace is to be
   * removed. So it goes also if one of them is given up on.
   */
  async function removeWith(entries: OutboxEntry[], session: Session): Promise<void> {
    if (entries.length === 0) return
    const ofSameSignIn = await identifyOwners(entries, session)
    const own = stillQueued(entries).filter((e) => {
      const claim = claimOf(e)
      return (claim != null && ofSameSignIn.has(claim)) || isOf(e, ownerAt(e.provider, session)) === true
    })
    rewrite(new Map(own.map(e => [entryId(e), { ...e, afterRemoval: true }])))
  }

  /** `setItem` and `multiSet`. */
  async function save(entries: [string, string][]): Promise<void> {
    for (const [key, value] of entries) {
      checkKey(key)
      assertValue(key, value)
    }
    if (entries.length === 0) return

    // The last pair for a key wins, as it would one `setItem` at a time.
    // CloudKit rejects a batch that names the same record twice.
    const latest = new Map(entries)
    // A value goes to the first provider with room for it. Those that have none
    // are to lose their older copy, and what is queued for one gives way if it is
    // of the same user.
    const targets = new Set(entries.map(([, value]) => options.providers.find(name => !outgrows(value, name))))
    const waiting = new Set(readOutbox().filter(e => latest.has(e.key)).map(e => e.provider))
    for (const name of options.providers) if (entries.some(([, value]) => outgrows(value, name))) waiting.add(name)
    // Whose that is, any of them may be the one to tell where there are several people.
    const isNeeded = (name: ProviderName): boolean =>
      writeMode === 'mirror' || targets.has(name) || seenAvailable.has(name) || waiting.has(name)
      || (waiting.size > 0 && areSeveral())
    const session = begin(options.providers.filter(isNeeded))
    for (const saves of laterSaves) saves.push(session)
    await writing([...latest.keys()], async () => {
      const failures = new Map<string, CloudSyncError>()
      const encoded = await Promise.all([...latest].map(async ([key, value]): Promise<WriteItem[]> => {
        try {
          return [{ key, value: await encode(key, value) }]
        }
        catch (e) {
          // The app's codec refuses this one. That says nothing about the others.
          failures.set(key, normalizeError(e))
          return []
        }
      }))
      const items = encoded.flat()
      if (items.length > 0) {
        const errors = writeMode === 'failover'
          ? await writeRouted(items, session)
          : await writeMany(await allAvailable(session), items, session)
        for (const [key, error] of errors) failures.set(key, error)
      }
      concludeWrite([...latest.keys()], failures)
    }, session)
  }

  /** Whether somebody else has surely signed in to the provider since. */
  async function isTaken(name: ProviderName, session: Session): Promise<boolean> {
    if (!isAskedForAccount(name)) return isOver(session, name)
    const views = [session.at(name), asOfNow(resolveProvider(name))]
    if (await areOfOneSignIn(views[0], views[1]) === true) return false
    const [then, now] = (await Promise.all(views.map(accountOf))).map(named)
    // A provider without views of itself only knows who is there now.
    const before = session.accounts.get(name) ?? then
    return before != null && now != null && before !== now
  }

  /**
   * `multiRemove` without the key check, for keys that came from a listing. What
   * these later saves have put in the place of a key stays, unless they are the
   * next user's. Gives the keys that are gone now.
   */
  async function removeMany(keys: string[], session?: Session, saves: Session[] = []): Promise<string[]> {
    const wanted = new Set(keys)
    return await writing([...wanted], async (session) => {
      const newer = reachedBy(saves)
      for (const name of options.providers)
        if (keys.some(key => newer.has(pairId(name, key))) && await isTaken(name, session)) throw accountSwitched(name)

      await removeWith(readOutbox().filter(e => wanted.has(e.key) && newer.has(entryId(e))), session)
      const spared = reachedBy(saves)
      const idsOf = (key: string): string[] => options.providers.map(name => pairId(name, key))
      const open = [...wanted].filter(key => !idsOf(key).every(id => spared.has(id)))
      // Every available provider, in both modes - see `removeItem`.
      if (open.length > 0) {
        const items = open.map(key => ({ key, value: null }))
        concludeWrite(open, await writeMany(await allAvailable(session), items, session, spared))
      }
      return [...wanted].filter(key => !idsOf(key).some(id => spared.has(id)))
    }, session)
  }

  const store: WithUsers = {
    [PRESENT_USER]: users.present,

    getItem: (key: string) => operation(async () => {
      checkKey(key)
      const result = await readAcross(key)
      // Nothing was reachable, so this is not an absent key - it is an unknown
      // one. Saying `null` here is the false negative the error contract exists
      // to prevent.
      if (!result.reachedAny) throw noneAvailable()
      return result.found ? result.value : null
    }),

    setItem: (key: string, value: string) => operation(() => save([[key, value]])),

    removeItem: (key: string) => operation(async () => {
      checkKey(key)
      // A delete has to reach every provider reads fall through to, in both
      // modes. Mirror wrote everywhere; failover may have written to a later
      // provider too - because the preferred one was down at the time, or
      // because tiering routed a large value past it. Removing from only the
      // preferred provider leaves that copy behind for reads to resurrect.
      await writing([key], async (session) => {
        concludeWrite([key], await writeMany(await allAvailable(session), [{ key, value: null }], session))
      })
    }),

    // A provider that cannot list does not hide the ones that can, but it is
    // reported. None of them answering is a failure, not an empty store.
    getAllKeys: () => operation(async () => (await listKeys(begin(options.providers))).keys),

    multiGet: (keys: string[]) => operation(async () => {
      for (const key of keys) checkKey(key)
      return keys.length === 0 ? [] : await readMany(keys)
    }),

    multiSet: (entries: [string, string][]) => operation(() => save(entries)),

    multiRemove: (keys: string[]) => operation(async () => {
      for (const key of keys) checkKey(key)
      if (keys.length > 0) await removeMany(keys)
    }),

    clear: () => operation(() => amongSaves(async (since) => {
      // One for all of it: what was listed in one account is not removed from another.
      const session = begin(options.providers)
      await runningWrites()
      // A write queued for a provider that is not available now is in no listing,
      // and would arrive after the clear. A flush may be sending it just now.
      const before = readOutbox()
      const sent = new Map(flushCounts)
      const { keys: listed, errors } = await listKeys(session)
      if (readOutbox().length > 0) {
        await askThere(options.providers, session)
        await identified(session)
      }
      // What somebody else has queued is neither theirs to remove nor to hear of.
      const queued = [...before.filter(({ key }) => flushCounts.get(key) !== sent.get(key)), ...ownAmong(readOutbox())]
      if (!storage.isOpen()) unseen.clearedBy = session
      const removed = await removeMany([...listed, ...queued.map(e => e.key)], session, since)
      // What was found is gone, but a provider that could not list may still
      // hold data. Resolving would report a deletion that did not happen.
      if (errors.length > 0) throw errors[0]
      return { removed }
    })),

    getAllItems: () => operation(async () => {
      const session = begin(options.providers)
      const { keys } = await listKeys(session)
      const items = await readMany(keys, session)
      const out: Record<string, string> = {}
      // Keys come from provider listings; a file named `__proto__` must land
      // as an entry, not be swallowed by the prototype setter.
      for (const [key, value] of items) if (value != null) setOwn(out, key, value)

      return out
    }),

    getQuota: () => operation(async () => {
      const asked = options.providers.filter(name => resolveProvider(name).getQuota != null)
      const session = begin(asked)
      const quotas = await Promise.all(asked.map(async (name) => {
        const p = session.at(name)
        try {
          if (!(await session.isThere(name))) return null
          askWhose(p, session)
          return await run(p, () => p.getQuota!())
        }
        catch (e) {
          reportError(normalizeError(e, name))
          return null
        }
      }))
      // The numbers are of whoever was there when each provider got to it.
      assertSameUser(session)
      const taken = await Promise.all(asked.map(async name => await isTaken(name, session) ? [name] : []))
      if (taken.some(names => names.length > 0)) {
        // The app hears of them first.
        await Promise.all(taken.flat().map(name => confirmAccount(resolveProvider(name), true)))
        throw overtaken()
      }
      return quotas.filter((q): q is QuotaInfo => q != null)
    }),

    migrate: ({ from, to, continueOnError = true, filter, onProgress }) => operation(() => amongSaves(async (since) => {
      if (!storage.isOpen())
        throw new CloudSyncError(
          ErrorCode.UNKNOWN,
          '[RNCloudSync] outboxStorage cannot be read, so nobody can tell which of the values are out of date. '
          + 'Migrate once it works.'
        )
      const session = begin([from, to])
      const src = session.at(from)
      const dst = session.at(to)
      /** What is read from one user must not land in another one's account, nor come from there. */
      const assertSameUsers = async (): Promise<void> => {
        for (const name of [from, to]) {
          if (isOver(session, name)) throw accountSwitched(name)
          // The provider says best itself what is wrong while nobody is there.
          if (!(await session.isThere(name)) && await isAvailable(resolveProvider(name))) throw nobodyAt(name)
        }
      }
      const queued = await queuedFor(src)
      await assertSameUsers()
      const all = withQueued(await run(src, () => src.getAllKeys()), queued)
      const keys = filter == null ? all : all.filter(filter)

      const outcomes = new Map<string, 'copied' | 'skipped' | CloudSyncError>()
      const settleKey = (key: string, outcome: 'copied' | 'skipped' | CloudSyncError): void => {
        outcomes.set(key, outcome)
        if (outcome instanceof CloudSyncError) reportError(outcome)
        if (onProgress != null) notify(() => onProgress(outcomes.size, keys.length))
      }

      /**
       * Whether the app has saved the key meanwhile, but not at the source. The
       * copy there is older. It must not land on the new value, or at a provider
       * that reads come to first.
       */
      const isOutdated = (key: string, saves: Set<string>[]): boolean => {
        if (!options.providers.includes(to)) return false
        const last = saves.map(ids => options.providers.filter(name => ids.has(pairId(name, key))))
          .find(names => names.length > 0)
        return last != null && !last.includes(from)
      }

      /**
       * What there is to copy of these keys, going by the queue as reads do. What
       * waits to be sent to the source would arrive there after the copy was made.
       * And while another provider is still to get a value too large for the
       * source, the copy there is an older one.
       *
       * Where the destination is still to get another value, that is left to the
       * queue. It is what the user has saved, and nobody can tell which is newer.
       *
       * Values move verbatim. Both ends sit behind the same codec, so decoding on
       * the way out only to encode again on the way in would be wasted work, and
       * for a codec with a random nonce would rewrite every byte.
       */
      const toCopy = async (keys: string[]): Promise<{ items: WriteItem[]; arriving: Map<string, OutboxEntry> }> => {
        const saves = [...since].reverse().map(save => reachedBy([save]))
        const wanted = keys.filter(key => !isOutdated(key, saves))
        const { waiting, outgrown } = await waitingAt(src, wanted, session)
        const arriving = await queuedFor(dst, wanted)
        const asked = wanted.filter(key => !waiting.has(key) && !outgrown.has(key))
        let stored: (string | null)[] = []
        if (asked.length === 1) stored = [await run(src, () => src.getItem(asked[0]))]
        else if (asked.length > 1) stored = await run(src, () => src.multiGet!(asked))
        const own = asked.map((key, i) => ({ key, value: stored[i] }))
        const items = [...waiting.values(), ...own].flatMap(({ key, value }) =>
          (value == null || value !== (arriving.get(key)?.value ?? value) ? [] : [{ key, value }]))
        return { items, arriving }
      }

      /** Copies these keys, or rejects. In one request at either end, so one that fails can fail them all. */
      const copy = async (keys: string[]): Promise<void> => {
        // Which end failed, so the error names the provider that raised it.
        let side: ProviderName = from
        try {
          await writing(keys, async () => {
            await assertSameUsers()
            const { items, arriving } = await toCopy(keys)
            const found = items.map(i => i.key)
            side = to
            if (found.length > 0)
              await withKeys(to, found, async () => {
                await assertSameUsers()
                await send(dst, items)
                noteCopied(found, from, to)
                // What was queued there has arrived with this, if it was the same
                // value, or is out of date. Left there, a value that is given up
                // on later would take the copy with it.
                const arrived = stillQueued(found.flatMap(key => arriving.get(key) ?? []))
                noteArrived(arrived)
                await evictOlderCopies(arrived, session)
                dequeue(found, to, session)
                settleOutdone(found, session)
              })
            for (const key of keys) settleKey(key, found.includes(key) ? 'copied' : 'skipped')
          }, session)
        }
        catch (e) {
          throw normalizeError(e, side)
        }
      }

      const copyOne = async (key: string): Promise<void> => {
        await copy([key]).catch((e: CloudSyncError) => {
          settleKey(key, e)
        })
      }

      if (!continueOnError)
        // One at a time, so nothing past the failure has been touched.
        for (const key of keys) {
          await copyOne(key)
          if (outcomes.get(key) instanceof CloudSyncError) break
        }

      else if (src.multiGet != null && dst.multiSet != null)
        for (const batch of chunk(keys, MIGRATE_BATCH))
          await copy(batch).catch(() => mapLimit(batch, WRITE_CONCURRENCY, copyOne))

      else
        await mapLimit(keys, WRITE_CONCURRENCY, copyOne)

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
    })),

    // Two flushes at once - a reconnect and a foreground firing together -
    // would each snapshot the queue and each re-send every entry in it.
    flushOutbox: async () => {
      openStorage()
      flushing ??= operation(drain).finally(() => {
        flushing = null
      })
      return await flushing
    },

    pendingWrites: () => {
      openStorage()
      return ownAmong(readOutbox()).map(e => ({ ...e }))
    },

    discardPendingWrites: (filter) => {
      openStorage()
      const removed = ownAmong(readOutbox()).filter(e => filter == null || filter(e))
      drop(removed, 'discarded')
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
        for (const un of accountSubscriptions) un()
        accountSubscriptions = subscribeToAccountChanges()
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
        releaseAccountChanges()
      }
    },

    dispose: () => {
      disposed = true
      unfollowRemoteChanges()
      remoteListeners.clear()
      accountListeners.clear()
      releaseAccountChanges()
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
    // Filled by `reportDropped`, whoever drops: naming the account, which the
    // flush's own availability check sets off, drops entries too.
    const dropped: DroppedWrite[] = []
    droppedInFlush = dropped
    let drained = 0
    /** Values a provider has turned down that may have older ones, by the batch they were sent in. */
    const turnedDown: { entries: OutboxEntry[]; errors: Map<string, CloudSyncError>; session: Session }[] = []
    /** What this flush has stored somewhere, by key. */
    const landed = new Map<string, string | null>()

    storage.retry()
    const byProvider = new Map<ProviderName, OutboxEntry[]>()
    for (const entry of readOutbox()) {
      const group = byProvider.get(entry.provider)
      if (group == null) byProvider.set(entry.provider, [entry])
      else group.push(entry)
    }

    async function drainProvider(name: ProviderName, all: OutboxEntry[]): Promise<void> {
      const now = Date.now()
      drop(all.filter(e => now - e.enqueuedAt > maxAgeMs), 'expired')
      // No wait is longer than the maximum. One that seems to be was set by a
      // clock that has gone back since.
      const isDue = ({ nextAttemptAt }: OutboxEntry): boolean =>
        nextAttemptAt <= now || nextAttemptAt > now + MAX_RETRY_AFTER_MS
      let due = all.filter(e => now - e.enqueuedAt <= maxAgeMs && isDue(e))
      if (due.length === 0) return

      let p: CloudProvider
      try {
        p = resolveProvider(name)
      }
      catch {
        // Not registered yet, by an app that does so after a sign-in for
        // example. The writes wait for it, until they are too old.
        return
      }

      // Asked afresh: a flush usually follows a reconnect or a sign-in, right
      // when a remembered "no" is wrong. Unavailable means signed out, so there
      // is nobody to deliver to; the writes wait, without using up attempts.
      invalidateAvailability(name)
      if (!(await isAvailable(p))) return
      due = await ofTheUserAt(p, due)

      for (const deletes of [false, true]) {
        const items = due.filter(e => (e.value == null) === deletes)
        // The provider is unreachable or asking for less. The rest of the
        // queue would only fail the same way, one timeout after another.
        for (const batch of chunk(items, needsRequestPerKey(p, deletes) ? FLUSH_BATCH_PER_KEY : FLUSH_BATCH))
          if (!(await sendQueued(name, batch))) return
      }
    }

    /** Drops writes queued for an account other than the one the provider has now. */
    async function ofTheUserAt(p: CloudProvider, due: OutboxEntry[]): Promise<OutboxEntry[]> {
      if (p.getAccountId == null) {
        await settleUnnamed(withClaims(due))
        return stillQueued(due).filter(e => claimOf(e) == null)
      }
      // Settles most of the unmarked ones too, so the queue is asked again what is left.
      const current = await askAccount(p)
      // Cannot tell whose account this is, so the marked writes wait. So do the
      // others where somebody was ever named: the provider can do it, and the
      // one on record may not be who is here now.
      if (current == null && !wasNeverNamed(p.name)) return []
      if (current == null) await settleUnnamed(withClaims(due))
      const queued = withClaims(stillQueued(due))
      if (current == null) {
        const now = asOfNow(p)
        const mayBeSent = await Promise.all(queued.map(async ({ claim }) =>
          claim == null || (!isGuess(claim, p.name) && await isOfSignIn(claim, now) !== false)))
        return queued.flatMap(({ entry }, i) => (entry.accountId == null && mayBeSent[i] ? [entry] : []))
      }
      await settleClaims(queued, current, { isOfNow: claim => isOfUserAt(p, claim) })
      // Nobody can say yet whose the others are.
      const left = stillQueued(due).filter(e => claimOf(e) == null)
      drop(left.filter(e => e.accountId != null && e.accountId !== current), 'accountChanged')
      return left.filter(e => e.accountId == null || e.accountId === current)
    }

    /** Resolves false when the provider should be left alone for the rest of this flush. */
    async function sendQueued(name: ProviderName, batch: OutboxEntry[]): Promise<boolean> {
      let session: Session | null = null
      /** Delivered, but too large for some provider, which may have an older copy. */
      let outgrown: OutboxEntry[] = []
      let retryOneByOne: OutboxEntry[] = []

      // Under the pairs' locks, so a direct write to the same key cannot run
      // alongside this re-send - see `withKeys`. What is still queued is decided
      // once they are held: a direct write that got there first has dropped or
      // replaced its entry.
      //
      // A public write to the key that is still running may be storing a newer
      // value at another provider, and updates this entry only when it is done.
      // So it is waited for, and a key it has been started for again is left out.
      const free = await onceFree(batch)
      if (free.length === 0) return true
      const goOn = await withKeys(name, free.map(e => e.key), async () => {
        // Asked again for every batch, and sent to that very account. Where
        // nothing reports a switch, another user can sign in at any moment.
        // A large value may have older copies elsewhere, of the same person.
        const own = session = begin(free.some(isLarge) ? options.providers.filter(isRegistered) : [])
        const p = own.at(name)
        const mine = new Set((await ofTheUserAt(p, free)).map(entryId))
        const live = stillQueued(free).filter(e => mine.has(entryId(e)) && !isHeld(e))
        if (live.length === 0) return true
        if (p.getAccountId != null) own.asked.set(name, Promise.resolve())
        const { accountId } = live[0]
        if (accountId != null) own.accounts.set(name, accountId)

        let whole: CloudSyncError | null = null
        let failed: Map<string, CloudSyncError> | null = null
        try {
          await send(p, live)
        }
        catch (e) {
          whole = normalizeError(e, name)
          failed = failuresOf(whole, name)
        }
        // Failed ones too: a lost response does not mean the value was not stored.
        bump(flushCounts, live.map(e => e.key))

        // One bad record can sink a batch for everybody. Sent one at a time, it
        // only fails itself. Pointless when the server was never reached, turned
        // the account away, or has said when to come back.
        const isForAll = whole != null
          && (neverArrived(whole) || isSignedOut(whole) || whole.retryAfterMs != null)
        if (whole != null && failed == null && live.length > 1 && !isForAll) {
          retryOneByOne = live
          return true
        }

        const errorOf = (e: OutboxEntry): CloudSyncError | undefined =>
          whole == null ? undefined : failed == null ? whole : failed.get(e.key)
        const delivered = live.filter(e => errorOf(e) == null)
        noteArrived(delivered)
        outgrown = delivered.filter(isLarge)
        drained += delivered.length
        for (const e of delivered) landed.set(e.key, e.value)
        if (delivered.some(e => e.value != null)) fullSince.delete(name)
        const errors = new Set(live.map(errorOf))
        for (const error of errors) {
          noteFull(name, error)
          if (error != null) reportError(error)
        }
        const undecided = new Map<string, CloudSyncError>()
        for (const e of live) {
          const error = errorOf(e)
          if (e.value != null && error != null && leavesOldCopy(error)) undecided.set(e.key, error)
        }
        if (undecided.size > 0)
          turnedDown.push({ entries: live.filter(e => undecided.has(e.key)), errors: undecided, session: own })
        settleSent(live.filter(e => !undecided.has(e.key) && !outgrown.includes(e)), errorOf)
        // Nobody is signed in after all, the provider has had enough for now, or
        // none of these got through to it. The rest would fare no better.
        if ([...errors].some(e => e != null && (isSignedOut(e) || e.code === ErrorCode.RATE_LIMITED))) return false
        return ![...errors].every(e => e != null && isBackPressure(e))
      })

      if (session != null) await evictStaleCopies(outgrown, session)
      for (const entry of retryOneByOne) if (!(await sendQueued(name, [entry]))) return false
      return goOn
    }

    /**
     * A queued value too large for some provider still has an older copy there:
     * `setItem` leaves it until the value has a home. Now it has one.
     *
     * The entries stay in the queue until those copies are gone. Reads go by
     * them, and if the app is killed before that, the next flush does it.
     */
    async function evictStaleCopies(delivered: OutboxEntry[], session: Session): Promise<void> {
      const free = await onceFree(delivered)
      if (free.length === 0) return
      await withKeys(WHOLE_STORE, free.map(e => e.key), async () => {
        // One that was replaced since is older than what is stored now.
        const live = stillQueued(free)
        await evictOlderCopies(live, session)
        for (const entry of live) session.outdone.set(entryId(entry), { entry })
        settleOutdone(live.map(e => e.key), session)
      })
    }

    /**
     * Gives up on the values that were turned down, once every provider has had
     * its turn. Where another one has the value, the older copy goes, as it does
     * with a write that is not queued. Where another one is still to get it, the
     * entry waits: reads go by it, and nobody would remove that copy later. If
     * that one has turned it down before, both are tried again at the same time,
     * so that they are given up on together.
     */
    async function giveUpTurnedDown(): Promise<void> {
      const down = turnedDown.flatMap(t => t.entries)
      // A key that is written again just now is left alone: that write settles it.
      const free = await onceFree(down)
      await withKeys(WHOLE_STORE, [...new Set(free.map(e => e.key))], async () => {
        const downIds = new Set(down.map(entryId))
        const others = readOutbox().filter(e => !downIds.has(entryId(e)))
        const changes = new Map<string, OutboxEntry | null>()
        const given = new Map<string, { entry: OutboxEntry; error?: CloudSyncError }>()
        /** Those whose older copy is still to be removed, by a provider that wants a sign-in first. */
        const away = new Set<string>()
        for (const { entries, errors, session } of turnedDown) {
          const over: OutboxEntry[] = []
          for (const e of stillQueued(entries.filter(entry => free.includes(entry)))) {
            const error = errors.get(e.key)
            const other = others.find(o => o.key === e.key && o.value === e.value)
            if (other == null) {
              over.push(e)
              given.set(entryId(e), { entry: e, error })
              continue
            }
            const nextAttemptAt = isTurnedDown(other.lastErrorCode)
              ? other.nextAttemptAt
              : Date.now() + TURNED_DOWN_PAUSE_MS
            changes.set(entryId(e), { ...e, nextAttemptAt, lastErrorCode: error?.code })
          }
          const elsewhere = await storedElsewhere(over.filter(e => !standsForRemoval(e)), session)
          const old = over.filter(e => standsForRemoval(e) || elsewhere.has(e))
          if (old.length === 0) continue
          for (const e of old) session.held.add(entryId(e))
          const outcomes = await evict(session.at(old[0].provider), old.map(e => e.key), session)
          old.forEach((e, i) => {
            const { error } = outcomes[i]
            if (error != null && hasLeft(error)) away.add(entryId(e))
          })
        }
        // In one go. With some of it gone and the rest still there, reads would
        // already give the older value, and the app has not been told yet.
        const over = stillQueued([...given.values()].map(({ entry }) => entry))
        for (const { entries, session } of turnedDown) settleOutdone(entries.map(e => e.key), session)
        for (const e of stillQueued(over))
          changes.set(entryId(e), leftToRemove({ ...e, afterRemoval: e.afterRemoval ?? away.has(entryId(e)) }))
        rewrite(changes)
        for (const e of over) reportDropped(e, 'notRetryable', given.get(entryId(e))!.error)
      })
    }

    /** The entries whose very value another provider has. */
    async function storedElsewhere(entries: OutboxEntry[], session: Session): Promise<Set<OutboxEntry>> {
      const found = new Set(entries.filter(e => landed.get(e.key) === e.value))
      for (const name of options.providers.filter(isRegistered))
        try {
          const p = session.at(name)
          const open = entries.filter(e => !found.has(e) && e.provider !== name && accepts(p, e.key))
          if (open.length === 0 || !(await session.isThere(name))) continue
          const copies = await fetchMany(p, open.map(e => e.key), false)
          for (const [i, e] of open.entries()) if (copies[i]?.value === e.value) found.add(e)
        }
        catch (e) {
          reportError(normalizeError(e, name))
        }

      return found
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
        const isOver = next != null && 'reason' in next
        if (isOver) gone.push(next)
        changes.set(entryId(entry), isOver ? leftToRemove(entry) : next)
      }
      rewrite(changes)
      for (const write of gone) reportDropped(write.entry, write.reason, write.error)
    }

    /** The entry to try again later, or why it is given up on. */
    function retryLater(entry: OutboxEntry, error: CloudSyncError): OutboxEntry | DroppedWrite {
      // The account was turned away, not the write: a token that has expired,
      // a session that ended. It waits for the sign-in like a write whose
      // provider says it is signed out, without using up attempts. Dropping it
      // lost everything queued each time a token ran out.
      if (isSignedOut(error)) return { ...entry, lastErrorCode: error.code }

      // A write only enters the queue for a retryable reason. If retrying it
      // now fails for one the user must act on - quota, a payload the store
      // will never accept - re-queueing turns it into a poison entry that
      // retries forever, never drains, and never surfaces.
      //
      // Cancelled is another user signing in between the account check and the
      // request. The next flush asks who is there and drops it, or sends it if
      // its own user is back.
      if (!isRetryable(error) && error.code !== ErrorCode.CANCELLED)
        return { entry, reason: 'notRetryable', error }

      // Being offline says nothing about the write. Counted, it would use up
      // whatever limit the app has set in the course of a flight.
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

    /**
     * A flush often follows a sign-in. Where nothing reports that it was
     * another user's, those who listen hear of it now, also with nothing queued.
     */
    async function noticeSwitches(): Promise<void> {
      if (accountListeners.size === 0) return
      const asked = options.providers.filter(name => seenAccounts.has(name) && isAskedForAccount(name))
      await Promise.all(asked.map(name => confirmAccount(resolveProvider(name), true)))
    }

    try {
      await Promise.all([
        ...[...byProvider].map(([name, entries]) => drainProvider(name, entries)),
        noticeSwitches(),
      ])
      await giveUpTurnedDown()
    }
    finally {
      droppedInFlush = null
    }
    return { drained, remaining: readOutbox().length, dropped }
  }

  /** The given entries that are still queued with the same value, as the queue holds them now. */
  function stillQueued(entries: OutboxEntry[]): OutboxEntry[] {
    if (entries.length === 0) return entries
    const current = new Map(readOutbox().map(e => [entryId(e), e]))
    return entries.flatMap((e) => {
      const now = current.get(entryId(e))
      return now != null && sameEntry(now, e) ? [now] : []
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

/** Why a write that failed like this waits, and for how long. */
function reasonFor(e: CloudSyncError | undefined): Reason {
  return { code: e?.code ?? '', waitMs: clampRetryAfterMs(e?.retryAfterMs) }
}

/** A failure of the connection or the account, not of the particular write. */
function isBackPressure(e: CloudSyncError): boolean {
  return isRetryable(e)
}

/** The provider turned the account away: nobody is signed in, or the session is over. */
function isSignedOut(e: CloudSyncError): boolean {
  return e.code === ErrorCode.NOT_SIGNED_IN
    || e.code === ErrorCode.AUTH_EXPIRED
    || e.code === ErrorCode.ACCOUNT_RESTRICTED
}

/** The provider works and knows its user, but does not take the value, now or later. */
function isTurnedDown(code: string | undefined): boolean {
  return code === ErrorCode.QUOTA_EXCEEDED || code === ErrorCode.PAYLOAD_TOO_LARGE || code === ErrorCode.UNKNOWN
}

/** Whether reads still find a key at a provider that failed to remove it like this. */
function goesOnShowing(e: CloudSyncError): boolean {
  return !isSignedOut(e)
    && e.code !== ErrorCode.INVALID_KEY
    && e.code !== ErrorCode.CONTAINER_MISCONFIGURED
    && e.code !== ErrorCode.UNSUPPORTED_PLATFORM
}

/** Whether what the provider has of the key is to be removed: by the entry, or before it was made. */
function standsForRemoval(e: OutboxEntry): boolean {
  return e.value == null || e.afterRemoval === true
}

/** What is left of a value that is given up on: the removal it took the place of, if there was one. */
function leftToRemove({ afterRemoval, ...entry }: OutboxEntry): OutboxEntry | null {
  if (entry.value == null || afterRemoval !== true) return null
  return { ...entry, value: null, attempts: 0, nextAttemptAt: Date.now() }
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

/** The records in a stored queue, whatever they are. An unreadable queue is an empty one. */
function parseOutbox(raw: string | null): unknown[] {
  if (raw == null) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  }
  catch {
    return []
  }
}

/**
 * Checked entry by entry: one malformed record in the storage must neither
 * throw on every write that looks at the queue, nor be sent.
 */
function isOutboxEntry(e: unknown): e is OutboxEntry {
  if (e == null || typeof e !== 'object') return false
  const o = e as Record<string, unknown>
  return isNonEmpty(o.key)
    && isNonEmpty(o.provider)
    && (o.value === null || typeof o.value === 'string')
    && Number.isFinite(o.attempts) && (o.attempts as number) >= 0
    && Number.isFinite(o.nextAttemptAt)
    && Number.isFinite(o.enqueuedAt)
    && (o.accountId === undefined || isNonEmpty(o.accountId))
}

function isNonEmpty(s: unknown): boolean {
  return typeof s === 'string' && s !== ''
}

function createMemoryOutboxStorage(): OutboxStorage {
  const map = new Map<string, string>()
  return {
    getString: (k: string) => map.get(k),
    set: (k: string, v: string) => { map.set(k, v) },
  }
}
