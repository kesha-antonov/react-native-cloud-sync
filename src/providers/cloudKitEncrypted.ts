import { Platform } from 'react-native'

import {
  getNativeCloudKitAccount, hasNativeModule, noteCloudKitUser, orNull, readForAccount, requireNativeModule,
  subscribeAccountEvents,
} from '../internal/nativeModule'
import { CloudSyncError, ErrorCode, normalizeError, unsupportedPlatform } from '../errors'
import { ENCRYPTED_RECORD_PREFIX, KV_ZONE } from '../internal/cloudKitRest'
import { toAccountStatus } from '../internal/enums'
import { gatherNative, getNativeRecords, throwIfFailed } from '../internal/nativeBatch'
import type { AccountChangeEvent, AccountStatus, CloudProvider, Unsubscribe } from '../types'

const NAME = 'cloudKitEncrypted' as const

/**
 * A record type of its own, deliberately.
 *
 * CloudKit records encryption in the *schema*: a field is encrypted or plain,
 * never both. Writing an encrypted `value` onto the same `KVBlob` type that
 * `cloudKit` uses for a plain one is a field-type conflict the server rejects,
 * so the two providers must not share a record type.
 */
const RECORD_TYPE = 'EncryptedKVBlob'

/** CloudKit's ceiling on a record name, which the prefix eats into. */
const CK_MAX_RECORD_NAME = 255

/**
 * The CloudKit record name for `key`.
 *
 * Prefixed because record names are unique per zone *across* record types: a
 * separate record type alone did not keep this provider's `token` apart from
 * `cloudKit`'s `token`, so one provider's delete removed the other's record.
 */
function toRecordName(key: string): string {
  const recordName = `${ENCRYPTED_RECORD_PREFIX}${key}`
  if (recordName.length > CK_MAX_RECORD_NAME)
    throw new CloudSyncError(
      ErrorCode.INVALID_KEY,
      `[RNCloudSync] '${key}' is too long for ${NAME}: with its '${ENCRYPTED_RECORD_PREFIX}' `
      + `record-name prefix it exceeds CloudKit's ${CK_MAX_RECORD_NAME}-character limit.`,
      { provider: NAME }
    )
  return recordName
}

/** The key a record name stands for. */
function toKey(recordName: string): string {
  return recordName.slice(ENCRYPTED_RECORD_PREFIX.length)
}

function isNative(): boolean {
  const os: string | undefined = Platform?.OS
  return (os === 'ios' || os === 'macos') && hasNativeModule()
}

function assertNative(): void {
  if (!isNative())
    throw unsupportedPlatform(
      NAME,
      'CloudKit end-to-end encryption is not a feature this package could add over REST. The key '
      + 'lives in the user\'s iCloud Keychain and never reaches Apple\'s servers, so CloudKit Web '
      + 'Services - the Android and web path - has nothing to decrypt with. Use the store facade '
      + 'with a `codec` for cross-platform encryption you hold the key to.'
    )
}

/** The key-value calls, by the keys the app knows. Those for one key share a request, as they do for `cloudKit`. */
const calls = gatherNative({
  getItem: key => orNull(requireNativeModule().ckGetRecord(RECORD_TYPE, toRecordName(key), KV_ZONE, true)),
  getItemWithMeta: async key =>
    (await getNativeRecords(RECORD_TYPE, [toRecordName(key)], true, NAME, { toKey }))[0],
  setItem: (key, value) =>
    requireNativeModule().ckSaveRecord(RECORD_TYPE, toRecordName(key), value, KV_ZONE, true),
  removeItem: async (key) => {
    await requireNativeModule().ckDeleteRecord(toRecordName(key), KV_ZONE)
  },
  multiGet: async keys =>
    (await getNativeRecords(RECORD_TYPE, keys.map(toRecordName), true, NAME, { toKey })).map(r => r?.value ?? null),
  multiGetWithMeta: keys => getNativeRecords(RECORD_TYPE, keys.map(toRecordName), true, NAME, { toKey }),
  multiSet: async (entries) => {
    if (entries.length === 0) return
    throwIfFailed(await requireNativeModule().ckSaveRecords(
      RECORD_TYPE,
      entries.map(([key]) => toRecordName(key)),
      entries.map(([, value]) => value),
      KV_ZONE,
      true
    ), NAME, toKey)
  },
  multiRemove: async (keys) => {
    if (keys.length === 0) return
    throwIfFailed(await requireNativeModule().ckDeleteRecords(keys.map(toRecordName), KV_ZONE), NAME, toKey)
  },
}, NAME)

async function on<T>(call: () => Promise<T>): Promise<T> {
  assertNative()
  try {
    return await call()
  }
  catch (e) {
    throw normalizeError(e, NAME)
  }
}

/**
 * CloudKit's own end-to-end encryption, via `CKRecord.encryptedValues`.
 *
 * The genuinely native answer to "can I store sensitive data here". Values
 * written through this provider are encrypted on device with a key from the
 * user's iCloud Keychain; Apple stores ciphertext and cannot read it, whether
 * or not the user has turned on Advanced Data Protection. Nothing to configure,
 * no key for you to manage, no passphrase for the user to lose.
 *
 * What it costs, and none of these are avoidable:
 *
 *   - **Apple platforms only.** The decryption key is in the iCloud Keychain,
 *     which CloudKit Web Services cannot reach, so a value written here is
 *     permanently unreadable from Android and web. Not a gap to be closed
 *     later - it is what end-to-end means. Reach for the store facade's
 *     `codec` if the same data has to be readable off-Apple.
 *   - **Not queryable.** CloudKit cannot index an encrypted field, so no
 *     server-side filtering or sorting on the value. `getAllKeys()` still
 *     works, because it lists record *names*, which are not encrypted.
 *   - **Record names are not encrypted either.** Your keys are visible to
 *     Apple; only values are protected. Do not put anything sensitive in a key.
 *   - **Its own record type** (`EncryptedKVBlob`), so it can coexist with
 *     `cloudKit` rather than colliding with its schema.
 *
 * Usable through the facade like any other provider, as long as every provider
 * in the list can actually serve the data:
 *
 * ```ts
 * const secrets = createCloudStore({ providers: ['cloudKitEncrypted'] })
 * ```
 *
 * Mixing it with `googleDrive` in one store is almost always a mistake - the
 * Drive copy would be plaintext, which quietly undoes the encryption.
 */
export const cloudKitEncrypted: CloudProvider = {
  name: NAME,

  isAvailable: async () => {
    // Not an error on Android or web: `isAvailable` is the method callers use
    // to branch without a try/catch, and this provider genuinely is not
    // available there.
    if (!isNative()) return false
    try {
      return await requireNativeModule().isAvailable()
    }
    catch {
      return false
    }
  },

  getAccountStatus: async (): Promise<AccountStatus> => {
    if (!isNative()) return 'couldNotDetermine'
    try {
      return toAccountStatus(await requireNativeModule().getAccountStatus())
    }
    catch (e) {
      throw normalizeError(e, NAME)
    }
  },

  getItem: key => on(() => calls.getItem(key)),
  /** The value with the time the server last changed it. */
  getItemWithMeta: key => on(() => calls.getItemWithMeta(key)),
  setItem: (key, value) => on(() => calls.setItem(key, value)),
  removeItem: key => on(() => calls.removeItem(key)),
  multiGet: keys => on(() => calls.multiGet(keys)),
  multiGetWithMeta: keys => on(() => calls.multiGetWithMeta(keys)),
  multiSet: entries => on(() => calls.multiSet(entries)),
  multiRemove: keys => on(() => calls.multiRemove(keys)),

  /**
   * Record names, which CloudKit does not encrypt - so listing works even
   * though the values cannot be queried.
   */
  getAllKeys: () => on(async () => {
    const names = await readForAccount(() => requireNativeModule().ckListRecordNames(RECORD_TYPE, KV_ZONE), NAME)
    // Only prefixed names are this provider's keys. An unprefixed record of
    // this type predates the prefix and is not readable through it, so it is
    // not listed as though it were.
    return names
      .filter(n => n.startsWith(ENCRYPTED_RECORD_PREFIX))
      .map(toKey)
  }),

  /** Which iCloud user is signed in, as `cloudKit` tells it. */
  getAccountId: async () => {
    if (!isNative()) return null
    try {
      return await getNativeCloudKitAccount()
    }
    catch (e) {
      throw normalizeError(e, NAME)
    }
  },

  /**
   * The same iCloud account as `cloudKit`, so the same events. Absent where
   * there is no native module to report them.
   */
  get onAccountChange(): CloudProvider['onAccountChange'] {
    return isNative() ? onNativeAccountChange : undefined
  },
}

function onNativeAccountChange(listener: (e: AccountChangeEvent) => void): Unsubscribe {
  noteCloudKitUser()
  return subscribeAccountEvents('cloudKit', NAME, listener)
}
