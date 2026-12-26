import { Platform } from 'react-native'

import {
  getICloudIdentity,
  getNativeModule,
  orNull,
  requireNativeModule,
  subscribeAccountEvents,
  subscribeNativeEvent,
} from '../internal/nativeModule'
import { normalizeError, unsupportedPlatform } from '../errors'
import type {
  AccountChangeEvent,
  AccountStatus,
  CloudProvider,
  RemoteChangeEvent,
  Unsubscribe,
} from '../types'
import type { RemoteChangeNativeEvent } from '../specs/NativeRNCloudSync'
import { toAccountStatus, toChangeReason } from '../internal/enums'
import { throwIfFailed } from '../internal/nativeBatch'
import { hasOwn } from '../internal/records'

const NAME = 'icloudKV' as const

/**
 * `NSUbiquitousKeyValueStore`.
 *
 * Apple-only by construction: there is no browser or Android API for the iCloud
 * key-value store, and no REST surface either. Reach for `cloudKit` when you
 * need the same data on Android or web.
 *
 * Hard limits, enforced here rather than left to fail silently at the OS layer:
 * 1 MB total, 1 MB per key, 1024 keys.
 */
const APPLE_PLATFORMS = ['ios', 'macos'] as const

/**
 * True on a platform where `NSUbiquitousKeyValueStore` can exist at all.
 *
 * `Platform.OS` is read defensively because a non-Metro web bundler
 * (webpack/Vite/Next) does not resolve the `.web.ts` platform extension, so
 * this file - not `icloudKV.web.ts` - is what a react-native-web build loads.
 * It must reach the same conclusion there by itself.
 */
function isApplePlatform(): boolean {
  const os: string | undefined = Platform?.OS
  return os != null && (APPLE_PLATFORMS as readonly string[]).includes(os)
}

function assertPlatform(): void {
  if (!isApplePlatform())
    throw unsupportedPlatform(
      NAME,
      `NSUbiquitousKeyValueStore exists only on Apple platforms (got '${String(Platform?.OS)}'). `
      + `Use the cloudKit provider for cross-platform access to the same account.`
    )
}

export const icloudKV: CloudProvider = {
  name: NAME,

  isAvailable: async () => {
    if (!isApplePlatform()) return false
    const m = getNativeModule()
    if (m == null) return false
    try {
      // The key-value store's own status, not CloudKit's: `isAvailable()` goes
      // through `CKContainer`, which raises an uncatchable `CKException` in an
      // app that has only the key-value-store entitlement.
      return (await m.kvGetAccountStatus()) === 'available'
    }
    catch {
      return false
    }
  },

  /**
   * Resolves `'couldNotDetermine'` off Apple platforms rather than throwing -
   * the same answer the `.web.ts` build gives, so a react-native-web bundle
   * behaves the same whether or not its bundler resolves platform extensions.
   * A status question has a truthful answer everywhere; only reads and writes
   * reject with `ERR_UNSUPPORTED_PLATFORM`.
   */
  getAccountStatus: async (): Promise<AccountStatus> => {
    if (!isApplePlatform()) return 'couldNotDetermine'
    try {
      return toAccountStatus(await requireNativeModule().kvGetAccountStatus())
    }
    catch (e) {
      throw normalizeError(e, NAME)
    }
  },

  /**
   * Which iCloud account the key-value store belongs to: an opaque id that
   * stays the same for one account on this device, and null when nobody is
   * signed in. Lets the store keep a queued write away from another account.
   */
  getAccountId: async () => {
    if (!isApplePlatform()) return null
    try {
      return await getICloudIdentity()
    }
    catch (e) {
      throw normalizeError(e, NAME)
    }
  },

  getItem: async (key: string) => {
    assertPlatform()
    try {
      return await orNull(requireNativeModule().kvGetItem(key))
    }
    catch (e) {
      throw normalizeError(e, NAME)
    }
  },

  setItem: async (key: string, value: string) => {
    assertPlatform()
    try {
      await requireNativeModule().kvSetItem(key, value)
    }
    catch (e) {
      throw normalizeError(e, NAME)
    }
  },

  removeItem: async (key: string) => {
    assertPlatform()
    try {
      await requireNativeModule().kvRemoveItem(key)
    }
    catch (e) {
      throw normalizeError(e, NAME)
    }
  },

  /** The store is a local dictionary, so a batch is one bridge call instead of one per key. */
  multiGet: async (keys: string[]) => {
    assertPlatform()
    try {
      const items = await requireNativeModule().kvGetItems(keys)
      return keys.map(key => hasOwn(items, key) ? items[key] : null)
    }
    catch (e) {
      throw normalizeError(e, NAME)
    }
  },

  multiSet: async (entries: [string, string][]) => {
    assertPlatform()
    try {
      throwIfFailed(await requireNativeModule().kvSetItems(
        entries.map(([key]) => key), entries.map(([, value]) => value)
      ), NAME)
    }
    catch (e) {
      throw normalizeError(e, NAME)
    }
  },

  multiRemove: async (keys: string[]) => {
    assertPlatform()
    try {
      await requireNativeModule().kvRemoveItems(keys)
    }
    catch (e) {
      throw normalizeError(e, NAME)
    }
  },

  getAllKeys: async () => {
    assertPlatform()
    try {
      return await requireNativeModule().kvGetAllKeys()
    }
    catch (e) {
      throw normalizeError(e, NAME)
    }
  },

  /**
   * How full the key-value store is.
   *
   * `totalBytes` is Apple's 1 MB ceiling rather than a per-account quota - the
   * key-value store has a fixed size, not a share of the user's iCloud storage.
   * The number worth watching, since exceeding it is silent.
   */
  getQuota: async () => {
    if (!isApplePlatform()) return null
    const m = getNativeModule()
    if (m == null) return null
    try {
      const usage = await m.kvGetUsage()
      return { usedBytes: usage.usedBytes, totalBytes: usage.totalBytes, provider: NAME }
    }
    catch (e) {
      throw normalizeError(e, NAME)
    }
  },

  onRemoteChange: (listener: (e: RemoteChangeEvent) => void): Unsubscribe =>
    subscribeNativeEvent<RemoteChangeNativeEvent>(
      'onRemoteChange',
      'remoteChange',
      (e) => {
        if (e.provider !== NAME) return
        listener({ keys: e.keys, reason: toChangeReason(e.reason), provider: NAME })
      }
    ),

  onAccountChange: (listener: (e: AccountChangeEvent) => void): Unsubscribe =>
    subscribeAccountEvents(NAME, NAME, listener),
}

/**
 * Every key and value in the store, in one call.
 *
 * Not part of the {@link CloudProvider} contract, because no other provider can
 * do it cheaply - CloudKit and Drive would both have to fetch every record.
 * Here the whole store is already a local dictionary, so this is one bridge hop
 * against the N+1 that `getAllKeys()` plus a read per key would cost.
 *
 * Values the store holds as something other than a string (it also accepts
 * numbers, dates and data) are omitted rather than coerced, since a
 * stringified number would not round-trip back through `setItem`.
 */
export async function getAllItems(): Promise<Record<string, string>> {
  assertPlatform()
  try {
    return await requireNativeModule().kvGetAllItems()
  }
  catch (e) {
    throw normalizeError(e, NAME)
  }
}

/**
 * Flushes pending changes to disk.
 *
 * Exposed separately because it is not part of the generic {@link CloudProvider}
 * contract - and because its semantics are routinely misread. It maps to
 * `NSUbiquitousKeyValueStore.synchronize()`, which schedules an upload; it does
 * not wait for or confirm one. A resolved `sync()` means "queued", never
 * "stored in iCloud".
 */
export async function sync(): Promise<boolean> {
  assertPlatform()
  try {
    return await requireNativeModule().kvSync()
  }
  catch (e) {
    throw normalizeError(e, NAME)
  }
}
