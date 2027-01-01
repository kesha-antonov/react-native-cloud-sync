import { Platform } from 'react-native'

import {
  assertStillSignedIn, getNativeCloudKitAccount, hasNativeModule, noteAccount, noteCloudKitUser, orNull,
  readForAccount, requireNativeModule, subscribeAccountEvents, subscribeNativeEvent,
} from '../internal/nativeModule'
import { getCloudKitClient, getSharedFileAdapter, isCloudKitConfigured } from '../config'
import {
  type CloudKitPin, CloudKitRestClient, type CloudKitRestConfig, ENCRYPTED_RECORD_PREFIX, KV_ZONE,
  MAX_ASSET_UPLOAD_BYTES,
} from '../internal/cloudKitRest'
import { cancelled, CloudSyncError, ErrorCode, errorFrom, normalizeError, unsupportedPlatform } from '../errors'
import { type Binding, type KeyValueMethods, withAccountViews } from '../internal/accountViews'
import { coalesceKeyValue, type KeyValueCalls } from '../internal/coalesce'
import { toAccountStatus } from '../internal/enums'
import { gatherNative, getNativeRecords, throwIfFailed } from '../internal/nativeBatch'
import { readFile, sizeOfFile, writeFile } from '../internal/localFiles'
import { createWriteOrder } from '../internal/writeOrder'
import type {
  AccountChangeEvent,
  AccountStatus,
  AssetProgressEvent,
  CloudProvider,
  ProviderName,
  Unsubscribe,
} from '../types'
import type { AssetProgressNativeEvent } from '../specs/NativeRNCloudSync'

const NAME = 'cloudKit' as const
const DEFAULT_ZONE_NAME = 'cloudKitDefaultZone' as const
const RECORD_TYPE = 'KVBlob'

/** Bytes of a downloaded asset handed to the file adapter at once. */
const WRITE_PIECE_BYTES = 4 * 1024 * 1024

/**
 * CloudKit private database.
 *
 * The only provider here that reaches the *same* data on every platform:
 *
 *   iOS / macOS  ->  CloudKit.framework, natively, no configuration
 *   Android      ->  CloudKit Web Services REST (see configureCloudKit)
 *   Web          ->  the same REST client
 *
 * On Android and web the user must sign in with an Apple ID to mint a
 * `ckWebAuthToken`, and that token lives 30 minutes - or 2 weeks if they ticked
 * "Keep me signed in" - with no documented refresh. Treat those platforms as
 * suited to a deliberate import/export ("bring my iPhone data over"), not to a
 * silent always-on backup. `googleDrive` is the better continuous backend there.
 */

/**
 * Writes a downloaded asset to its file. An adapter may take base64, and all of
 * a 50 MB asset at once would be another 67 MB in memory next to the bytes.
 */
async function writeInPieces(uri: string, bytes: Uint8Array): Promise<void> {
  const adapter = getSharedFileAdapter()
  await writeFile(adapter, uri, bytes.subarray(0, WRITE_PIECE_BYTES), true)
  for (let start = WRITE_PIECE_BYTES; start < bytes.length; start += WRITE_PIECE_BYTES)
    await writeFile(adapter, uri, bytes.subarray(start, start + WRITE_PIECE_BYTES), false)
}

/** True when this platform talks to CloudKit natively rather than over REST. */
function isNative(): boolean {
  // `Platform?.OS` rather than `Platform.OS`: on a react-native-web build served
  // by a bundler that does not resolve platform extensions, this module is what
  // loads, and it has to answer 'not native' rather than throw.
  const os: string | undefined = Platform?.OS
  return (os === 'ios' || os === 'macos') && hasNativeModule()
}

/**
 * Rejects a key in `cloudKitEncrypted`'s record-name namespace.
 *
 * Both providers share one zone, and CloudKit record names are unique across
 * record types, so a plain key spelled like an encrypted record name would
 * address - and could delete - the encrypted provider's record.
 */
function assertPlainKey(key: string, provider: string): void {
  if (key.startsWith(ENCRYPTED_RECORD_PREFIX))
    throw new CloudSyncError(
      ErrorCode.INVALID_KEY,
      `[RNCloudSync] '${key}' starts with '${ENCRYPTED_RECORD_PREFIX}', which is reserved for `
      + `cloudKitEncrypted's record names.`,
      { provider }
    )
}

/** Drops record names in `cloudKitEncrypted`'s namespace from a listing. */
function plainKeys(names: string[]): string[] {
  return names.filter(n => !n.startsWith(ENCRYPTED_RECORD_PREFIX))
}

/** The key-value calls natively, through the framework. `zone` is null for the default one. */
function nativeCalls(name: ProviderName, zone: string | null): KeyValueCalls<unknown> {
  const read = (keys: string[]): ReturnType<typeof getNativeRecords> =>
    getNativeRecords(RECORD_TYPE, keys, false, name, { zone })
  return {
    getItem: key => orNull(requireNativeModule().ckGetRecord(RECORD_TYPE, key, zone, false)),
    getItemWithMeta: async key => (await read([key]))[0],
    setItem: (key, value) => requireNativeModule().ckSaveRecord(RECORD_TYPE, key, value, zone, false),
    removeItem: async (key) => {
      await requireNativeModule().ckDeleteRecord(key, zone)
    },
    multiGet: async keys => (await read(keys)).map(r => r?.value ?? null),
    multiGetWithMeta: read,
    multiSet: async (entries) => {
      if (entries.length === 0) return
      throwIfFailed(await requireNativeModule().ckSaveRecords(
        RECORD_TYPE, entries.map(([key]) => key), entries.map(([, value]) => value), zone, false
      ), name)
    },
    multiRemove: async (keys) => {
      if (keys.length > 0) throwIfFailed(await requireNativeModule().ckDeleteRecords(keys, zone), name)
    },
  }
}

/** The same through a REST client. */
function restCalls(client: CloudKitRestClient): KeyValueCalls<CloudKitPin> {
  return {
    getItem: (key, pin) => client.getRecord(key, RECORD_TYPE, pin),
    getItemWithMeta: (key, pin) => client.getRecordWithMeta(key, RECORD_TYPE, pin),
    setItem: (key, value, pin) => client.saveRecord(key, value, RECORD_TYPE, pin),
    removeItem: (key, pin) => client.deleteRecord(key, RECORD_TYPE, true, pin),
    multiGet: (keys, pin) => client.getRecords(keys, RECORD_TYPE, pin),
    multiGetWithMeta: (keys, pin) => client.getRecordsWithMeta(keys, RECORD_TYPE, pin),
    multiSet: (entries, pin) => client.saveRecords(entries, RECORD_TYPE, pin),
    multiRemove: (keys, pin) => client.deleteRecords(keys, RECORD_TYPE, pin),
  }
}

/** Everything one path does with keys: natively, or through one REST client. */
interface KeyAccess {
  /**
   * Calls for one key that are made at the same time share a request: a screen
   * full of hooks, or a `Promise.all` over `setItem`. CloudKit takes the writes
   * to a zone one after another whatever the client does, so fifty saves at
   * once took as long as fifty in a row.
   */
  calls: KeyValueCalls<CloudKitPin>
  list: (pin?: CloudKitPin) => Promise<string[]>
  /** Notes who is signed in, for a call that is not sent at once. Natively that is seen to where it is needed. */
  begin?: () => CloudKitPin
  /** Rejects when an answer is no longer about the one who is signed in. */
  assertStillThere?: (pin: CloudKitPin) => Promise<void>
}

const nativeAccess: KeyAccess = {
  calls: gatherNative(nativeCalls(NAME, KV_ZONE), NAME),
  list: () => readForAccount(() => requireNativeModule().ckListRecordNames(RECORD_TYPE, KV_ZONE), NAME),
}

/** The default zone has no change feed, so there the names come from a query. */
const nativeDefaultZoneAccess: KeyAccess = {
  calls: gatherNative(nativeCalls(DEFAULT_ZONE_NAME, null), DEFAULT_ZONE_NAME),
  list: () => readForAccount(() => requireNativeModule().ckQueryRecordNames(RECORD_TYPE), DEFAULT_ZONE_NAME),
}

const restAccess = new WeakMap<CloudKitRestClient, KeyAccess>()
const restDefaultZoneAccess = new WeakMap<CloudKitRestClient, KeyAccess>()

/**
 * One per client and zone, so that a provider and what its `forCurrentAccount`
 * returns share their requests. The zones share the client, because CloudKit
 * takes each web auth token once.
 */
function accessThrough(client: CloudKitRestClient, defaultZone = false): KeyAccess {
  const accesses = defaultZone ? restDefaultZoneAccess : restAccess
  const known = accesses.get(client)
  if (known != null) return known
  const access: KeyAccess = {
    // The client has one request on its way at a time, so what is asked for
    // meanwhile has to wait in any case.
    calls: coalesceKeyValue(restCalls(client), { atOnce: { reads: 1, writes: 1 }, signInOf: pin => pin.session }),
    list: pin => client.queryRecordNames(RECORD_TYPE, pin),
    begin: () => client.begin(defaultZone),
    assertStillThere: pin => client.assertStillThere(pin),
  }
  accesses.set(client, access)
  return access
}

/**
 * What a provider does with keys. `access` is asked every time, since the REST
 * client can be configured at any point. With a `pin`, all of it is for the
 * sign-in that was noted under and no other.
 */
function keyValue(name: ProviderName, access: () => KeyAccess, pin?: CloudKitPin): KeyValueMethods {
  /** Refuses keys of `cloudKitEncrypted`, and puts the provider's name on errors. */
  async function on<T>(
    keys: string[],
    call: (access: KeyAccess, pin: CloudKitPin | undefined) => Promise<T>
  ): Promise<T> {
    for (const key of keys) assertPlainKey(key, name)
    try {
      const through = access()
      return await call(through, pin ?? through.begin?.())
    }
    catch (e) {
      throw errorFrom(e, name)
    }
  }

  /** A read. Whoever has a `pin` sees to it themselves what the answer is worth by the time it is there. */
  const read: typeof on = (keys, call) => on(keys, async (through, mine) => {
    const answer = await call(through, mine)
    if (pin == null && mine != null) await through.assertStillThere?.(mine)
    return answer
  })

  return {
    getItem: key => read([key], ({ calls }, mine) => calls.getItem(key, mine)),
    /** The value with the time the server last changed it. */
    getItemWithMeta: key => read([key], ({ calls }, mine) => calls.getItemWithMeta(key, mine)),
    setItem: (key, value) => on([key], ({ calls }, mine) => calls.setItem(key, value, mine)),
    removeItem: key => on([key], ({ calls }, mine) => calls.removeItem(key, mine)),
    getAllKeys: () => read([], async ({ list }, mine) => plainKeys(await list(mine))),
    multiGet: keys => read(keys, ({ calls }, mine) => calls.multiGet(keys, mine)),
    /** {@link CloudProvider.multiGet} with server modification times. */
    multiGetWithMeta: keys => read(keys, ({ calls }, mine) => calls.multiGetWithMeta(keys, mine)),
    multiSet: entries => on(entries.map(([key]) => key), ({ calls }, mine) => calls.multiSet(entries, mine)),
    multiRemove: keys => on(keys, ({ calls }, mine) => calls.multiRemove(keys, mine)),
  }
}

/** The methods of a provider that goes through `client`, for the sign-in of this moment. */
function boundTo(client: CloudKitRestClient, name: ProviderName, defaultZone = false): Binding {
  const pin = client.begin(defaultZone)
  return {
    methods: {
      ...keyValue(name, () => accessThrough(client, defaultZone), pin),
      getAccountId: () => client.getAccountId(pin),
    },
    signIn: () => client.signInOf(pin),
    isSignedIn: () => client.wasSignedIn(pin),
  }
}

export const cloudKit: CloudProvider = withAccountViews({
  name: NAME,

  isAvailable: async () => {
    if (isNative())
      try {
        return await requireNativeModule().isAvailable()
      }
      catch {
        return false
      }

    if (!isCloudKitConfigured()) return false
    try {
      // Memoised inside the client: the store asks before every provider read,
      // and an unmemoised probe made each read cost two network round trips.
      return await getCloudKitClient().isReachable()
    }
    catch {
      return false
    }
  },

  getAccountStatus: async (): Promise<AccountStatus> => {
    if (isNative())
      try {
        return toAccountStatus(await requireNativeModule().getAccountStatus())
      }
      catch (e) {
        throw normalizeError(e, NAME)
      }

    // Over REST there is no account-status endpoint; possession of a web auth
    // token is the closest equivalent signal.
    if (!isCloudKitConfigured()) return 'noAccount'
    try {
      return await getCloudKitClient().hasAuthToken() ? 'available' : 'noAccount'
    }
    catch (e) {
      throw normalizeError(e, NAME)
    }
  },

  /**
   * Which iCloud user is signed in.
   *
   * Natively the device knows, also offline: see `getNativeCloudKitAccount`.
   * Over REST it is what the app says (`getAccountId` in the config), or what
   * CloudKit answers for the token, asked once per sign-in.
   */
  getAccountId: async () => {
    try {
      if (isNative()) return await getNativeCloudKitAccount()
      return isCloudKitConfigured() ? await getCloudKitClient().getAccountId() : null
    }
    catch (e) {
      throw normalizeError(e, NAME)
    }
  },

  /** Native where the framework is there, the configured REST client everywhere else. Decided per call. */
  ...keyValue(NAME, () => (isNative() ? nativeAccess : accessThrough(getCloudKitClient()))),

  clearCaches: () => {
    // The memoised reachability answer was recorded for the previous account's
    // web auth token and says nothing about the new one.
    if (!isNative() && isCloudKitConfigured()) getCloudKitClient().clearCache()
  },

  /**
   * Deliberately absent, rather than present and silent.
   *
   * This provider used to expose `onRemoteChange`, and it could never fire: the
   * only `remoteChange` the native layer emits comes from
   * `NSUbiquitousKeyValueStore.didChangeExternallyNotification` and is tagged
   * `icloudKV`, so the filter here never matched. A subscription that accepts a
   * listener and never calls it is worse than no method at all - the caller has
   * no way to tell it apart from "nothing has changed yet".
   *
   * Implementing it properly is not a small gap to paper over. CloudKit reports
   * record changes through `CKFetchRecordZoneChangesOperation` with a server
   * change token that somebody has to keep and ask with, or through a
   * `CKDatabaseSubscription` delivered over APNs, which needs push entitlements
   * and a silent-notification handler in the host app. Either is a real feature
   * with a storage or entitlement cost, not a missing line.
   *
   * Until then: `cloudKit.onRemoteChange == null` is checkable, `icloudKV` and
   * `googleDrive` both report changes, and `onAccountChange` below does fire.
   */

  /**
   * Account changes, where the device reports them. Over REST nothing does, so
   * there the property is absent, for the reason `onRemoteChange` is: the store
   * takes a provider that has it to tell of every switch, and what it would
   * conclude from the silence of a listener that is never called is wrong.
   */
  get onAccountChange(): CloudProvider['onAccountChange'] {
    return isNative() ? onNativeAccountChange : undefined
  },
// Over REST only. Natively the device tells of another user signing in, which is what the store goes by there.
}, () => (isNative() || !isCloudKitConfigured() ? null : boundTo(getCloudKitClient(), NAME)))

function onNativeAccountChange(listener: (e: AccountChangeEvent) => void): Unsubscribe {
  noteCloudKitUser()
  return subscribeAccountEvents(NAME, NAME, listener)
}

/**
 * The records `cloudKit` had up to 0.6.0, which are in CloudKit's default zone.
 *
 * `cloudKit` keeps its records in a zone of their own since 0.7.0 and does not
 * look anywhere else. This is for an app that has released an earlier version:
 * to bring the records over with `migrate()`, or to go on with the old place
 * while users still have such a version on another device.
 *
 * Everything but the zone is as for `cloudKit`, with two differences. The
 * default zone has no change feed, so `getAllKeys()` is a query, which CloudKit
 * answers only with a queryable index on `recordName`. And assets and backups
 * are in this zone too, so `removeItem()` with the name of one deletes it.
 */
export const cloudKitDefaultZone: CloudProvider = withAccountViews({
  name: DEFAULT_ZONE_NAME,
  isAvailable: () => cloudKit.isAvailable(),
  getAccountStatus: () => named(DEFAULT_ZONE_NAME, () => cloudKit.getAccountStatus()),
  getAccountId: () => named(DEFAULT_ZONE_NAME, () => cloudKit.getAccountId!()),

  ...keyValue(DEFAULT_ZONE_NAME, () => (
    isNative() ? nativeDefaultZoneAccess : accessThrough(getCloudKitClient(), true)
  )),

  clearCaches: () => cloudKit.clearCaches?.(),

  get onAccountChange(): CloudProvider['onAccountChange'] {
    return isNative() ? onNativeDefaultZoneAccountChange : undefined
  },
}, () => (isNative() || !isCloudKitConfigured() ? null : boundTo(getCloudKitClient(), DEFAULT_ZONE_NAME, true)))

function onNativeDefaultZoneAccountChange(listener: (e: AccountChangeEvent) => void): Unsubscribe {
  noteCloudKitUser()
  return subscribeAccountEvents(NAME, DEFAULT_ZONE_NAME, listener)
}

/** Puts the provider's own name on the errors of a call that goes through another one. */
async function named<T>(name: ProviderName, call: () => Promise<T>): Promise<T> {
  try {
    return await call()
  }
  catch (e) {
    throw errorFrom(e, name)
  }
}

/**
 * A CloudKit provider with its own REST credentials and its own name.
 *
 * `configureCloudKit` sets one client for the whole process. That is right for
 * a normal app, but leaves no way to reach two containers at once - a staging
 * container beside production, or a migration that copies between them - and no
 * way for two tests to hold different configurations.
 *
 * REST only, and that is not a limitation that can be lifted: the native path
 * authenticates as whatever iCloud account the *device* is signed into, so
 * "another set of credentials" has no meaning there. On iOS this therefore
 * still talks to CloudKit Web Services rather than to `CloudKit.framework`.
 */
export function createCloudKitProvider(
  config: CloudKitRestConfig & { name?: ProviderName }
): CloudProvider {
  const client = new CloudKitRestClient(config)
  const name = config.name ?? NAME

  return withAccountViews({
    name,

    isAvailable: async () => {
      try {
        return await client.isReachable()
      }
      catch {
        return false
      }
    },

    getAccountStatus: async (): Promise<AccountStatus> => {
      try {
        return await client.hasAuthToken() ? 'available' : 'noAccount'
      }
      catch (e) {
        throw errorFrom(e, name)
      }
    },

    /** Who is signed in, where the config tells: see `getAccountId` there. */
    getAccountId: async () => {
      try {
        return await client.getAccountId()
      }
      catch (e) {
        throw errorFrom(e, name)
      }
    },

    ...keyValue(name, () => accessThrough(client)),

    clearCaches: () => {
      client.clearCache()
    },
  }, () => boundTo(client, name))
}

/** Custom zones. Native only - the REST client uses the default zone. */
export const zones = {
  create: async (zoneName: string): Promise<void> => {
    try {
      await requireNativeModule().ckCreateZone(zoneName)
    }
    catch (e) {
      throw normalizeError(e, NAME)
    }
  },
  remove: async (zoneName: string): Promise<void> => {
    try {
      await requireNativeModule().ckDeleteZone(zoneName)
    }
    catch (e) {
      throw normalizeError(e, NAME)
    }
  },
  list: async (): Promise<string[]> => {
    try {
      return await requireNativeModule().ckListZones()
    }
    catch (e) {
      throw normalizeError(e, NAME)
    }
  },
}

/**
 * Listeners for asset progress on Android/web, where there is no native event
 * emitter to bridge - {@link assets.onProgress} subscribes here instead when
 * not native, and the REST upload/download path publishes into it.
 */
const restAssetProgressListeners = new Set<(e: AssetProgressEvent) => void>()

function publishRestAssetProgress(e: AssetProgressEvent): void {
  for (const listener of [...restAssetProgressListeners])
    try {
      listener(e)
    }
    catch (error) {
      // A listener that throws must not fail the transfer it is watching.
      console.error('[RNCloudSync] An onProgress listener threw.', error)
    }
}

interface AssetWrite {
  zone: string
  record: string
  /** None for a removal, which takes every field of the record. */
  field?: string
}

const assetWrites = createWriteOrder<AssetWrite>((a, b) =>
  a.zone === b.zone && a.record === b.record && (a.field == null || b.field == null || a.field === b.field))

/**
 * For a native call that has to wait, which must not go to whoever has signed
 * in since. Over REST a pin says from the start whose it is.
 */
function holdForAccount(): () => Promise<void> {
  const noted = noteAccount()
  return () => assertStillSignedIn(noted, NAME)
}

/**
 * Binary assets (`CKAsset`).
 *
 * What is asked for last stays: a `save` or `remove` waits for the earlier ones
 * of the same record and field.
 *
 * Native on iOS/macOS. On Android and web, `save`/`fetch` go through CloudKit
 * Web Services' own asset-upload protocol (request a single-use upload URL,
 * POST the bytes, attach the returned descriptor to the record) - see
 * {@link MAX_ASSET_UPLOAD_BYTES} for the one hard limit that comes with it.
 * Custom zones and the native temporary-directory fallback remain native-only
 * (`ERR_UNSUPPORTED_PLATFORM`), since the REST client has no equivalent of
 * either.
 *
 * Assets are deliberately an explicit API rather than something the store
 * facade routes to automatically: the caller passes a file path, not a string,
 * so there is no way to infer the intent from a `setItem` call.
 */
export const assets = {
  /**
   * Uploads a local file as a field on a record.
   *
   * Progress is reported per record through {@link onProgress}. Natively, a
   * `CKAsset` is streamed from disk so a large file never has to be held in
   * memory; over REST the whole file is read once, which is fine given
   * {@link MAX_ASSET_UPLOAD_BYTES} - CloudKit Web Services itself caps a
   * single asset upload at 15 MB, so nothing this package could stream would
   * ever be large enough to need it.
   */
  save: async (
    options: {
      recordName: string
      fieldName: string
      /** `file://` URL or a plain path. */
      fileUri: string
      recordType?: string
      zoneName?: string | null
    }
  ): Promise<void> => {
    // Same namespace rule as the key-value methods: an asset write must not be
    // able to address - and overwrite - a cloudKitEncrypted record.
    assertPlainKey(options.recordName, NAME)
    const write = { zone: options.zoneName ?? '', record: options.recordName, field: options.fieldName }
    if (isNative()) {
      try {
        await assetWrites.run(write, () => requireNativeModule().ckSaveAsset(
          options.recordType ?? RECORD_TYPE,
          options.recordName,
          options.fieldName,
          options.fileUri,
          options.zoneName ?? null
        ), holdForAccount)
      }
      catch (e) {
        throw normalizeError(e, NAME)
      }
      return
    }

    if (options.zoneName != null)
      throw unsupportedPlatform(
        NAME,
        'Custom zones are implemented natively only; the REST client uses the default zone.'
      )

    try {
      // Checked in this order deliberately: whether CloudKit itself is even
      // reachable is the more fundamental requirement, so it should surface
      // first rather than being masked by a missing file adapter.
      const client = getCloudKitClient()
      const adapter = getSharedFileAdapter()
      // Whose file it is, is settled now. Reading it takes time.
      const pin = client.begin()
      await assetWrites.run(write, async () => {
        const size = await sizeOfFile(adapter, options.fileUri)
        if (size > MAX_ASSET_UPLOAD_BYTES)
          throw new CloudSyncError(
            ErrorCode.PAYLOAD_TOO_LARGE,
            `[RNCloudSync] '${options.fileUri}' is ${size} bytes; CloudKit Web Services caps a single `
            + `asset upload at ${MAX_ASSET_UPLOAD_BYTES} bytes. Use the googleDrive provider for larger `
            + `files on Android and web.`,
            { provider: NAME, limitBytes: MAX_ASSET_UPLOAD_BYTES, actualBytes: size }
          )

        const bytes = await readFile(adapter, options.fileUri, 0, size)
        await client.uploadAsset(
          options.recordName,
          options.fieldName,
          bytes,
          (bytesTransferred, bytesTotal) => publishRestAssetProgress({
            recordName: options.recordName,
            fieldName: options.fieldName,
            bytesTransferred,
            bytesTotal,
          }),
          options.recordType,
          pin
        )
      })
    }
    catch (e) {
      throw errorFrom(e, NAME)
    }
  },

  /**
   * Downloads an asset field and resolves a local file path, or `null` when the
   * record or field does not exist.
   *
   * Pass `destinationUri` for anything the user is going to keep or hand to a
   * share sheet. Natively, without it the file lands in the app's temporary
   * directory as `rncs-asset-<hash of zone, record and field>`, and iOS may reclaim that
   * at any time - fine for restoring straight back into the app, wrong for an
   * export. Parent directories are created if they do not exist. Over REST,
   * `destinationUri` is required: there is no OS-managed temporary directory
   * this package can fall back to without a native module.
   */
  fetch: async (
    options: {
      recordName: string
      fieldName: string
      /**
       * What `save` was given, if it was given one. Over REST a record of
       * another type is refused; natively the type is not looked at.
       */
      recordType?: string
      zoneName?: string | null
      destinationUri?: string
    }
  ): Promise<string | null> => {
    assertPlainKey(options.recordName, NAME)
    if (isNative())
      try {
        return await readForAccount(() => orNull(requireNativeModule().ckFetchAsset(
          options.recordName,
          options.fieldName,
          options.zoneName ?? null,
          options.destinationUri ?? null
        )), NAME)
      }
      catch (e) {
        throw normalizeError(e, NAME)
      }

    if (options.zoneName != null)
      throw unsupportedPlatform(
        NAME,
        'Custom zones are implemented natively only; the REST client uses the default zone.'
      )
    if (options.destinationUri == null)
      throw unsupportedPlatform(
        NAME,
        'A default temporary-directory destination is implemented natively only. Pass '
        + 'destinationUri explicitly on Android and web.'
      )

    try {
      const bytes = await getCloudKitClient().fetchAsset(
        options.recordName,
        options.fieldName,
        (bytesTransferred, bytesTotal) => publishRestAssetProgress({
          recordName: options.recordName,
          fieldName: options.fieldName,
          bytesTransferred,
          bytesTotal,
        }),
        options.recordType
      )
      if (bytes == null) return null

      await writeInPieces(options.destinationUri, bytes)
      return options.destinationUri
    }
    catch (e) {
      throw errorFrom(e, NAME)
    }
  },

  /**
   * Deletes the record an asset is on, with everything else on that record.
   * A record that is not there is not an error.
   *
   * Waits for a `save` to the record that is still running. {@link cancel} it
   * first when it need not be finished.
   *
   * The key-value records live in a zone of their own, so
   * `cloudKit.removeItem` does not reach a record `save` made.
   */
  remove: async (
    options: {
      recordName: string
      /** What `save` was given, if it was given one. Only REST sends it. */
      recordType?: string
      zoneName?: string | null
    }
  ): Promise<void> => {
    assertPlainKey(options.recordName, NAME)
    const write = { zone: options.zoneName ?? '', record: options.recordName }
    try {
      if (isNative()) {
        await assetWrites.run(
          write,
          () => requireNativeModule().ckDeleteRecord(options.recordName, options.zoneName ?? null),
          holdForAccount
        )
        return
      }
      if (options.zoneName != null)
        throw unsupportedPlatform(
          NAME,
          'Custom zones are implemented natively only; the REST client uses the default zone.'
        )
      const client = getCloudKitClient()
      const pin = client.begin()
      await assetWrites.run(
        write,
        () => client.deleteRecord(options.recordName, options.recordType ?? RECORD_TYPE, false, pin)
      )
    }
    catch (e) {
      throw normalizeError(e, NAME)
    }
  },

  /**
   * Cancels an in-flight {@link save} or {@link fetch}, rejecting that call
   * with `ERR_CANCELLED`. Resolves true when there was a transfer to cancel.
   *
   * Identified by record and field rather than by a handle, because that is
   * what identifies a transfer everywhere else in this API - `onProgress`
   * reports the same pair, so a UI already has it.
   *
   * A REST `save`/`fetch` cannot be stopped once it has started, for want of a
   * handle to do it with. So on Android and web this only cancels a `save` that
   * is still waiting for an earlier one, and otherwise resolves `false`.
   */
  cancel: async (
    options: { recordName: string; fieldName: string }
  ): Promise<boolean> => {
    // Those that wait first, or the end of the one ahead would start them.
    const dropped = assetWrites.drop(
      ({ record, field }) => record === options.recordName && field === options.fieldName,
      () => cancelled(NAME)
    )
    if (!isNative()) return dropped
    try {
      return await requireNativeModule().ckCancelAsset(options.recordName, options.fieldName) || dropped
    }
    catch (e) {
      throw normalizeError(e, NAME)
    }
  },

  /**
   * Upload/download progress for asset transfers.
   *
   * Native on iOS/macOS, bridged from the same event every transfer already
   * reports. On Android/web there is no native module to bridge, so this
   * subscribes to the in-JS feed the REST `save`/`fetch` path publishes into
   * instead - same event shape either way.
   */
  onProgress: (listener: (e: AssetProgressEvent) => void): Unsubscribe => {
    if (isNative())
      return subscribeNativeEvent<AssetProgressNativeEvent>(
        'onAssetProgress',
        'assetProgress',
        (e) => {
          listener({
            recordName: e.recordName,
            fieldName: e.fieldName,
            bytesTransferred: e.bytesTransferred,
            bytesTotal: e.bytesTotal,
          })
        }
      )

    restAssetProgressListeners.add(listener)
    return () => restAssetProgressListeners.delete(listener)
  },
}
