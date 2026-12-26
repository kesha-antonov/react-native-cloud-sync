import { AppState } from 'react-native'

import { getGoogleDriveClient, isGoogleDriveConfigured } from '../config'
import { type KeyValueMethods, withAccountViews } from '../internal/accountViews'
import { GoogleDriveClient, type DrivePin, type GoogleDriveConfig } from '../internal/googleDriveRest'
import { errorFrom } from '../errors'
import type { AccountStatus, CloudProvider, ProviderName, RemoteChangeEvent } from '../types'

const NAME = 'googleDrive' as const

/**
 * How often the change cursor is polled once something subscribes.
 *
 * 30s is a compromise: fast enough that a second device feels responsive,
 * slow enough that a backgrounded app is not spending battery on a feed that
 * is usually empty.
 */
const DEFAULT_POLL_INTERVAL_MS = 30_000

/** What the provider does with keys. With a `pin`, for the account it was noted under and no other. */
function keyValue(name: ProviderName, getClient: () => GoogleDriveClient, pin?: DrivePin): KeyValueMethods {
  /** Errors come out with the provider's name on them. */
  async function on<T>(call: (client: GoogleDriveClient) => Promise<T>): Promise<T> {
    try {
      return await call(getClient())
    }
    catch (e) {
      throw errorFrom(e, name)
    }
  }

  return {
    getItem: key => on(client => client.getItem(key, pin)),
    getItemWithMeta: key => on(client => client.getItemWithMeta(key, pin)),
    setItem: (key, value) => on(client => client.setItem(key, value, pin)),
    removeItem: key => on(client => client.removeItem(key, pin)),
    getAllKeys: () => on(client => client.getAllKeys(pin)),

    /**
     * Drive has no batch endpoint for content, so these still transfer one file
     * per key, a few at a time. What they save is the lookup before each one:
     * names resolve to file ids together, one listing per 50 keys.
     */
    multiGet: keys => on(client => client.getItems(keys, pin)),
    multiSet: entries => on(client => client.setItems(entries, pin)),
    multiRemove: keys => on(client => client.removeItems(keys, pin)),

    /**
     * Values plus `modifiedTime` for many keys. The name lookups - which is
     * where the timestamps come from - collapse into one listing per 50 keys;
     * each value is still its own download, since Drive has no batch endpoint
     * for content. Lets the store resolve a batch read without one fresh
     * `getItemWithMeta` listing per key.
     */
    multiGetWithMeta: keys => on(client => client.getItemsWithMeta(keys, pin)),
  }
}

/**
 * Builds a Drive provider over whichever client `getClient` returns.
 *
 * Written as a factory so the package-level singleton and the per-instance
 * providers from {@link createGoogleDriveProvider} share one implementation
 * instead of two copies that drift.
 */
function makeDriveProvider(
  name: ProviderName,
  getClient: () => GoogleDriveClient,
  isConfigured: () => boolean,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS
): CloudProvider {
  const provider: CloudProvider = {
    name,
    requestPerKey: true,

    isAvailable: async () => {
      if (!isConfigured()) return false
      try {
        // Only asks the app for a token, and counts one that cannot be renewed
        // offline as there. Deliberately does not list files - `isAvailable` is
        // safe to call on a render path, and a full listing is a paginated
        // network round trip.
        return await getClient().hasToken()
      }
      catch {
        return false
      }
    },

    getAccountStatus: async (): Promise<AccountStatus> =>
      isConfigured() && await getClient().hasToken() ? 'available' : 'noAccount',

    getAccountId: async () => isConfigured() ? await getClient().getAccountId() : null,

    ...keyValue(name, getClient),

    /**
     * Storage usage for the Google account.
     *
     * Drive reports no per-folder figure, so this is the whole account's -
     * which is the number that matters anyway, since that is the limit a write
     * actually hits. `totalBytes` is absent on pooled/unlimited accounts.
     */
    getQuota: async () => {
      try {
        return { ...(await getClient().getQuota()), provider: name }
      }
      catch (e) {
        throw errorFrom(e, name)
      }
    },

    clearCaches: () => {
      // Memoised file ids belong to the account that was signed in when they
      // were recorded. Handing them to the next user is a cross-account leak.
      if (isConfigured()) getClient().clearCache()
      stopWatching()
      // The cursor belonged to the previous account, but the subscribers did
      // not: stopping here without restarting left every existing
      // `onRemoteChange` listener silently subscribed to nothing after an
      // account switch.
      if (changeListeners.size > 0) startWatching()
    },

    /**
     * Fires when another device changed something in `appDataFolder`.
     *
     * Drive has no push channel a mobile client can subscribe to - its webhooks
     * need a public HTTPS endpoint to deliver to - so this polls Drive's change
     * cursor. That is the honest implementation, and it is cheap: a poll with
     * nothing to report is one request returning an empty list.
     *
     * Polling starts with the first subscriber and stops with the last, so an
     * app that never subscribes never makes a request. Interval comes from
     * `changePollIntervalMs` (default 30s).
     */
    onRemoteChange: (listener) => {
      changeListeners.add(listener)
      startWatching()
      return () => {
        changeListeners.delete(listener)
        if (changeListeners.size === 0) stopWatching()
      }
    },
  }

  // ---------------------------------------------------------- change polling

  const changeListeners = new Set<(e: RemoteChangeEvent) => void>()
  let timer: ReturnType<typeof setInterval> | null = null
  let cursor: string | null = null
  /** The client the cursor came from, and the account where it could tell. A cursor is good for one user. */
  let cursorClient: GoogleDriveClient | null = null
  let cursorAccount: string | null = null
  let polling = false
  /**
   * Bumped on every stop, so a poll that was already in flight when watching
   * stopped (an unsubscribe, an account switch) cannot write the previous
   * session's cursor - or report its changes - into the next one.
   */
  let generation = 0

  function startWatching(): void {
    // Not configured yet is fine: `poll` waits for it. Giving up here left a
    // listener added before `configureGoogleDrive` subscribed to nothing.
    if (timer != null) return

    // Take the starting cursor now, not one interval later: anything another
    // device wrote between subscribing and the first tick would otherwise land
    // before the cursor and never be reported.
    void poll()
    timer = setInterval(() => {
      void poll()
    }, pollIntervalMs)
    // Never hold the process open for a background poll - this is a cache
    // refresh, not work anyone is waiting on.
    timer.unref?.()
  }

  function stopWatching(): void {
    if (timer != null) clearInterval(timer)
    timer = null
    cursor = null
    cursorAccount = null
    generation += 1
  }

  function tell(event: RemoteChangeEvent): void {
    for (const l of [...changeListeners])
      try {
        l(event)
      }
      catch (e) {
        // The cursor has moved on, so the listeners after this one would
        // never hear about these changes again.
        console.error('[RNCloudSync] An onRemoteChange listener threw.', e)
      }
  }

  async function poll(): Promise<void> {
    // Skip rather than queue: a poll that outruns its interval on a slow link
    // would otherwise pile up requests behind it.
    if (polling || !isConfigured()) return
    // Nobody is looking. The cursor stays, so the first poll back in the
    // foreground reports everything that happened meanwhile.
    if (AppState?.currentState === 'background') return
    polling = true
    const started = generation

    try {
      const client = getClient()
      if (client !== cursorClient) {
        cursor = null
        cursorAccount = null
        cursorClient = client
      }
      // Signed out, or with a token Drive has refused: every tick would fail
      // the same way. The cursor stays for when there is a token again.
      if (!(await client.hasToken())) return

      // All of this poll is about one account, also when the app switches meanwhile.
      const pin = client.begin()
      const whose = client.getAccountId(pin).catch(() => null)
      if (cursor == null) {
        // First tick only establishes the starting cursor. Reporting everything
        // that ever happened as "just changed" would make every subscriber
        // re-read the whole store on launch.
        const [start, account] = await Promise.all([client.getStartPageToken(pin), whose])
        if (started !== generation) return
        cursor = start
        cursorAccount = account
        return
      }

      const account = await whose
      if (started !== generation) return
      if (cursorAccount != null && account !== cursorAccount) {
        // Not known this time, so the cursor may be somebody else's. Next time.
        if (account == null) return
        // Drive tells nobody that another user has signed in. Taking the last
        // one's cursor further would pass over what changed for this one, and
        // everything on the screen is still the last one's.
        const start = await client.getStartPageToken(pin)
        if (started !== generation) return
        cursor = start
        cursorAccount = account
        tell({ keys: [], reason: 'accountChange', provider: name })
        return
      }

      const { names, nextToken } = await client.pollChanges(cursor, pin)
      if (started !== generation) return
      cursor = nextToken
      cursorAccount = account
      if (names.length > 0) tell({ keys: names, reason: 'serverChange', provider: name })
    }
    catch {
      // A failed poll is not the app's problem: the next tick tries again, and
      // the cursor is only advanced on success so nothing is skipped.
    }
    finally {
      polling = false
      // Watching restarted while this poll ran, and the restart found it busy.
      // Without a cursor now, changes until the next tick would go unreported.
      if (started !== generation && timer != null) void poll()
    }
  }

  return withAccountViews(provider, () => {
    if (!isConfigured()) return null
    // One client and one account from here on, also when the app configures another.
    const client = getClient()
    const pin = client.begin()
    return {
      methods: { ...keyValue(name, () => client, pin), getAccountId: () => client.getAccountId(pin) },
      signIn: () => client.signInOf(pin),
      isSignedIn: () => client.hasToken(pin),
    }
  })
}

/**
 * Google Drive `appDataFolder`, using the credentials from
 * `configureGoogleDrive()`.
 *
 * The only provider that works identically on iOS, Android and web, which makes
 * it the sensible continuous backend for cross-platform apps - CloudKit's
 * Android/web path needs a periodic Apple ID re-auth, this does not.
 */
export const googleDrive: CloudProvider = makeDriveProvider(
  NAME,
  getGoogleDriveClient,
  isGoogleDriveConfigured
)

/**
 * A Drive provider with its own credentials and its own name.
 *
 * `configureGoogleDrive` sets one client for the whole process, which is right
 * for the overwhelmingly common single-account app but leaves no way to reach
 * two accounts at once - a profile switcher, a "copy my data to another
 * account" flow, or a test that needs two isolated instances. Those need a
 * provider that owns its config rather than reading a module-level singleton.
 *
 * ```ts
 * const work = createGoogleDriveProvider({
 *   name: 'drive:work',
 *   getAccessToken: () => workToken(),
 * })
 * const store = createCloudStore({ providers: ['drive:work'] })
 * store.registerProvider(work)
 * ```
 */
export function createGoogleDriveProvider(
  config: GoogleDriveConfig & {
    name?: ProviderName
    /** How often `onRemoteChange` polls Drive's change cursor. Default 30000. */
    changePollIntervalMs?: number
  }
): CloudProvider {
  const client = new GoogleDriveClient(config)
  return makeDriveProvider(
    config.name ?? NAME,
    () => client,
    () => true,
    config.changePollIntervalMs
  )
}
