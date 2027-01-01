# Troubleshooting

## "The native module doesn't seem to be linked"

Run `pod install` and rebuild; restarting Metro isn't enough. Expo Go can't load custom native modules, so use a development build.

## Writes appear to work but nothing reaches iCloud

Check `getAccountStatus()`. A signed-out device accepts writes locally but never uploads them, with no error.

```ts
const status = await icloudKV.getAccountStatus()
if (status !== 'available') promptSignIn(status)
```

## `ERR_CONTAINER_MISCONFIGURED`

Natively, check in order:

1. `Info.plist` has `RNCloudSyncContainerIdentifier`. Without it CloudKit is disabled. The Expo config plugin writes it; bare projects add it by hand ([Platform Notes](PLATFORM_NOTES.md#entitlements)).
2. The app has the iCloud entitlement.
3. The container identifier matches the container in the CloudKit Console.

Over REST, CloudKit's `ACCESS_DENIED` also maps here: the user lacks rights to the record type, zone or database. Check the security roles in the Console; signing in again won't help.

A request CloudKit rejects as invalid maps here too, and the message says what it rejected.

## `getAllKeys()` is slow on CloudKit

On Android and the web, the record type has no queryable index on `recordName`. CloudKit then refuses the query, and the keys are read from the zone's change feed, which also goes through every record that was removed. Add a **Queryable** index on `recordName` for `KVBlob` in the CloudKit Console and deploy it to Production ([the index](providers/cloudkit.md#the-index-for-getallkeys)). `getAllKeys()` rejects with `Field 'recordName' is not marked queryable` when the change feed could not be read either; the index is the way out there too.

On Apple platforms only the first listing on a device is slow, in a zone with a long history. After that a listing asks [only for what is new](providers/cloudkit.md#how-the-keys-are-listed).

`migrate()`, `clear()` and `getAllItems()` list the keys first, so they are slow for the same reason.

## CloudKit values saved by an earlier version are not found

Up to 0.6.0 the key-value records were in the default zone. They are now in [a zone of their own](providers/cloudkit.md#where-the-records-are), and the old ones are not read. They are still in the user's database, and since 0.7.1 the provider `cloudKitDefaultZone` reaches them. Copy them once:

```ts
import { cloudKit, createCloudStore } from 'react-native-cloud-sync'

const store = createCloudStore({ providers: ['cloudKit'] })

// Without the filter an old value would replace one saved since the update.
const present = new Set(await cloudKit.getAllKeys())
const { failed } = await store.migrate({
  from: 'cloudKitDefaultZone',
  to: 'cloudKit',
  filter: key => !present.has(key),
})
```

Remember that it is done once `failed` is empty. Run again later, it would bring back keys the user has removed in the meantime.

`migrate()` lists the old keys with a query, and CloudKit refuses it without [a queryable index on `recordName`](providers/cloudkit.md#the-index-for-getallkeys), on Apple platforms as well. If you know your keys, you need no index:

```ts
import { cloudKit, cloudKitDefaultZone } from 'react-native-cloud-sync'

const value = await cloudKit.getItem('settings') ?? await cloudKitDefaultZone.getItem('settings')
```

An app of yours on 0.6.0 or earlier sees only the default zone. While your users may have one on another device, keep saving there what it has to find.

Records of `cloudKitEncrypted` moved too, and `cloudKitDefaultZone` does not read those.

Assets and backups did not move. Their records are deleted with `cloudKitAssets.remove()` and `cloudKitBackup.remove()`, no longer with `cloudKit.removeItem()`.

## CloudKit works in debug and fails in the release build

Development creates schema fields on first write; Production only has what you **Deploy Schema Changes**. See [the schema](providers/cloudkit.md#development-creates-it-for-you-production-does-not).

## Nothing appears on the other device

Check that both devices use the same iCloud account and the same environment (Development and Production are separate datastores), and that the record type exists there.

## Android CloudKit stops working after a while

Expected: see [the constraint](providers/cloudkit.md#the-constraint-on-android-and-web). On `ERR_AUTH_EXPIRED`, and on the `ERR_NOT_SIGNED_IN` that [follows it](#err_not_signed_in-although-the-app-has-a-token), prompt for sign-in instead of retrying.

If it stops after exactly one request, check that the token is persisted, not re-read from an empty store.

## `ERR_NOT_SIGNED_IN` although the app has a token

The token was refused: Google Drive answered HTTP 401 for it, or the CloudKit session over REST has ended. `onAuthExpired` was called once when that happened. Until `getAccessToken` or `getAuthToken` returns another token, the provider reports itself signed out and a store skips it. Sign the user in again and return the new token.

Or one of these functions rejected. Anything but a failure of the network counts as nobody being signed in, and the `cause` of the error a direct call to the provider rejects with says what it was.

## `ERR_AUTH_EXPIRED` although the user has just signed in

Read the message. If it says `please check you have the correct API Token for this container`, CloudKit refused the API token, not the user's session, and signing in again changes nothing. Check that `apiToken`, `containerIdentifier` and `environment` in `configureCloudKit` belong together: a token is made for one container and one environment.

## The Apple ID sign-in WebView does nothing on Android

- The **Sign In Callback** in the CloudKit Console must exactly match the scheme you intercept: `cloudkit-<container-id>://callback`.
- `onShouldStartLoadWithRequest` misses Android's server-side 302 redirects. Intercept at the native page-load level instead.

## Queued writes disappear when the app restarts

The outbox defaults to in-memory. Pass `outboxStorage` backed by MMKV or another **synchronous** store; see [the outbox](store.md#making-it-durable).

## `getItem` returns null but the data definitely exists

`null` means the key doesn't exist in the configured providers. Check:

- Availability: `getItem` only falls through providers where `isAvailable()` is true.
- Key names: Drive keys are file names, CloudKit keys are record names. Make sure you use the same string.

## Reads are slow on Google Drive

Drive has no batch endpoint for content, so every value is a request of its own, 6 at a time. Ask for many keys in one `multiGet`, not one after another, and for many small values at launch prefer one larger blob. See [Performance notes](providers/google-drive.md#performance-notes).

## An oversized write fails locally

By design: `ERR_PAYLOAD_TOO_LARGE` (with `limitBytes` and `actualBytes`) is raised before the request. Use a larger provider, or let the [facade](store.md#tiering) route by size.

## Everything works on iOS and nothing works on web

`icloudKV` has no browser implementation and rejects with `ERR_UNSUPPORTED_PLATFORM`. Branch on `isAvailable()`, or use the facade with `googleDrive` in the list.

## `ERR_INVALID_KEY` on a key that used to work

Keys are now validated before the request against every configured provider. `settings/theme` is fine for the key-value store but illegal as a CloudKit record name ([keys](store.md#keys)).

Rename the key, run it through `sanitizeKey`, or pass `validateKeys: false`.

## `getItem` throws `ERR_NOT_SIGNED_IN` where it used to return null

Intentional: see [absent vs broken](errors.md#distinguishing-absent-from-broken). `null` now means "at least one provider answered and none had the key". When nothing was reachable, you get an error.

To restore the old behaviour at one call site:

```ts
const value = await store.getItem(key).catch(() => null)
```

First check what that call site does with `null`.

## Queued writes vanish after the user switches account

Intentional: see [account switches](store.md#account-switches). The queue belongs to the previous user, so it is dropped instead of flushed into the new account, and `onDropped` reports each write with reason `accountChanged`. Signing out and back in to the same account keeps it.

If those writes must survive, keep the value locally (MMKV) and write it again for the new account if it still belongs there.

## A transfer hangs forever

Every request has a time limit, natively and over REST ([the limits](store.md#timeouts)). A file transfer has none as a whole, because a large file takes as long as it takes: show its progress and offer to [cancel it](recipes.md#cancel-a-large-transfer).

`ERR_TIMEOUT` means the wait was abandoned; the operation may still be in flight, so it is retryable.

What the library can't limit is a provider or a `codec` of your own that never settles. The first is covered by `createCloudStore({ timeoutMs })`, the second by nothing.

## The iCloud Drive folder does not appear in Files.app

Entitlements alone sync files but leave the folder hidden. Add the Info.plist entry from [iCloud Drive setup](providers/icloud-drive.md#setup), and mind the `CFBundleShortVersionString` caching gotcha there.

## An iCloud Drive file reads as empty

It's a placeholder: the file exists in the account but isn't downloaded to this device. Call `icloudDocuments.fetch({ name })` first; see [iCloud Drive](providers/icloud-drive.md#fetch-before-you-read).
