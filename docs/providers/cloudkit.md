# CloudKit

The user's [private CloudKit database][ckdb]: [records][ckrecord], [custom zones][ckzone], [binary assets][ckasset]. The only provider that reaches the same data from iOS, Android and the web.

## When to use it

Your app's real data on Apple platforms, optionally reachable elsewhere. Records hold more than key-value entries (1 MB each, not 1 MB total) and are queryable.

| | iOS / macOS | Android | Web |
|---|:---:|:---:|:---:|
| Records | native | REST | REST |
| Custom zones | native | - | - |
| Assets (`CKAsset`) | native | REST (15 MB cap) | REST (15 MB cap) |
| Remote change events | native | - | - |
| Auth | implicit | Apple ID sign-in | Apple ID sign-in |

Per-record limit: 1 MB, excluding assets ([all limits][cklimits]). Oversized writes reject locally with `ERR_PAYLOAD_TOO_LARGE`.

## The schema

CloudKit is schema-bound. A missing schema is the most common reason a CloudKit app works in debug and fails in release. This package uses one record type:

| | |
|---|---|
| Record type | `KVBlob` |
| `value` | String - holds what `setItem` writes |
| `<fieldName>` | Asset - one per `cloudKitAssets` field you use |
| `<fieldName>__size` | Int(64) - byte count written with each asset |

Example: `cloudKitAssets.save({ recordName: 'avatar', fieldName: 'image' })` needs `image` (Asset) and `image__size` (Int) on `KVBlob`. `cloudKitBackup` defaults to `backup`/`file`, so it needs `file` and `file__size`. Record names are data, not schema; only field names and types must exist.

The `__size` field lets a restore report real progress from the first callback.

### Development creates it for you. Production does not.

Development adds fields on first write. Production only has what you deploy with **Deploy Schema Changes** in the Console; a release build that writes an undeployed field fails at runtime. Before your first release, write every field once in Development (or add it by hand), then deploy.

### The index for `getAllKeys()`

An app for Apple platforms needs none for `cloudKit`: `getItem`, `setItem` and `removeItem` address records by name, and `getAllKeys()` reads the zone's [change feed](#how-the-keys-are-listed).

Add it if you use CloudKit [on Android or the web](#setup-on-android-and-web). There `getAllKeys()` runs a query (`/records/query`), and CloudKit refuses to query a record type without a queryable index on `recordName`. A new container has none. In the Console, under **Indexes** for `KVBlob`, add:

| Field | Index type |
|---|---|
| `recordName` | **Queryable** |

Deploy it to Production too.

`getAllKeys()` works without the index as well. When CloudKit refuses the query, the names are read from the change feed (`/changes/zone`). That is slower where many keys have come and gone, because the feed also goes through every record that was removed. The refusal is remembered until the app restarts, so only the first listing asks in vain, and an index added while the app runs is used from the next launch.

## Setup on Apple platforms

Entitlements plus [the schema](#the-schema). The container identifier goes in `Info.plist` as `RNCloudSyncContainerIdentifier`, not in JavaScript; the Expo config plugin writes it, a bare project adds it by hand. Without it CloudKit is disabled: every call rejects with `ERR_CONTAINER_MISCONFIGURED`, `isAvailable()` resolves false, and nothing falls back to `iCloud.<bundle id>`. See [Platform Notes](../PLATFORM_NOTES.md#entitlements).

## Setup on Android and web

In the [CloudKit Console][console]:

1. Create a **Client** API token under API Access ([how tokens work][ckauth]). Not a server-to-server key; see [the constraint](#the-constraint-on-android-and-web).
2. Set the **Sign In Callback** to `cloudkit-<container-id>://callback`.
3. If you use `environment: 'production'`, deploy [the schema](#the-schema) and its `recordName` index to Production. Development and Production are separate datastores; debug and release builds do not see each other's data.

Then configure the REST path:

```ts
import { configureCloudKit } from 'react-native-cloud-sync'

configureCloudKit({
  containerIdentifier: 'iCloud.com.your.app',
  apiToken: CLOUDKIT_CLIENT_TOKEN,
  environment: 'production',
  getAuthToken: () => secureStore.get('ckWebAuthToken'),
  onAuthTokenChanged: token => secureStore.set('ckWebAuthToken', token),
  onAuthExpired: () => promptAppleSignIn(),
  getAccountId: () => currentUser()?.id ?? null,   // optional, see "Who is signed in"
})
```

A Client token grants only what the signed-in user can already do, so it is safe to ship in the app binary. A server-to-server private key is not.

### Saving the token as it changes

CloudKit accepts each `ckWebAuthToken` [for one round trip][ckauth] and returns its replacement with the response. The client switches to the new token by itself, and sends requests one at a time so that no two of them spend the same token.

Save the token from `onAuthTokenChanged` to the place `getAuthToken` reads. Without that, the saved token is already spent on the next launch and the user has to sign in again. The next request waits for the promise you return, so don't call the provider from inside the callback.

The token `getAuthToken` returns decides whose data a call is about. Read it before you wait for anything else: the token of somebody who signs in meanwhile would count as the caller's.

Return `null`, or reject, when nobody is signed in. If the token comes from a server of your own, pass on what the request rejects with: a failure of the network is told apart, so the user still counts as signed in and writes are queued instead of refused.

### Getting a `ckWebAuthToken`

1. `GET https://api.apple-cloudkit.com/database/1/<container>/<env>/public/users/current?ckAPIToken=<token>`
2. The response is **HTTP 421** with a `redirectURL` in a top-level error dict.
3. Load `redirectURL` in a WebView.
4. Intercept navigation to your callback scheme and read `ckWebAuthToken` from the query string.

Intercept at the native page-load level. `onShouldStartLoadWithRequest` is unreliable for Android's server-side 302s. A custom `cloudkit-...://` scheme is easier to intercept reliably than an `https` URL.

## Records

```ts
import { cloudKit } from 'react-native-cloud-sync'

await cloudKit.setItem('playlist', JSON.stringify(tracks))

const raw = await cloudKit.getItem('playlist')
// null means no such record. Nothing else returns null.

await cloudKit.removeItem('playlist')

const names = await cloudKit.getAllKeys()
```

The key is the record name, so reads fetch by name with no query.

Keys starting with `rncs-enc.` are reserved for [`cloudKitEncrypted`](../encryption.md#cloudkits-native-encryption). Record names are unique across record types, so `cloudKit` rejects these keys with `ERR_INVALID_KEY` and omits them from `getAllKeys()`.

Natively, identifiers CloudKit would crash on reject with `ERR_INVALID_KEY`:

- record and zone names: 1 to 255 characters (UTF-16 units)
- record types and field names: ASCII letters, digits and `_`, not starting with a digit, at most 255 characters (249 for an asset field, to leave room for `__size`)
- field names CloudKit reserves for metadata (`recordID`, `recordType`, `creationDate`, `creatorUserRecordID`, `modificationDate`, `lastModifiedUserRecordID`, `recordChangeTag`, `etag`, `modifiedByDevice`, `changedKeys`, `allTokens`)

Reads check the record type: a record with the requested name that is not a `KVBlob` rejects with `ERR_INVALID_KEY` (native and REST).

Concurrent writes are last-write-wins on both paths (native `.changedKeys`, REST `forceUpdate`), so two devices never deadlock on a change-tag conflict. See [Concurrent writes](#concurrent-writes).

### Where the records are

Key-value records, plain and [encrypted](../encryption.md#cloudkits-native-encryption), live in a [record zone][ckzone] named `RNCloudSync`, on both paths. CloudKit works through a batch much faster there than in the default zone: measured on an iPhone, 200 records are saved in about 1.5 seconds instead of 17, and deleted in 8 instead of 25.

Up to 0.6.0 they were in the default zone. `cloudKitDefaultZone` is the same provider for the records there, see [how to bring them over](../troubleshooting.md#cloudkit-values-saved-by-an-earlier-version-are-not-found). Assets and backups are in the default zone too, so do not remove their records through it.

There is nothing to set up. The first save of a user makes the zone, once. Until then it does not exist, and a read, a delete and `getAllKeys()` treat that as an empty store. The same goes after the user deletes the app's iCloud data in Settings.

Assets and backups stay in the default zone unless you pass a `zoneName`. So `cloudKit.removeItem()` does not delete an asset's record and `getAllKeys()` does not list it; [`cloudKitAssets.remove`](#assets) does the first.

### How the keys are listed

Natively `getAllKeys()` reads the zone's change feed (`CKFetchRecordZoneChangesOperation`). It needs nothing set up, and unlike a query it knows of every save and removal at once.

The feed is the history of the zone, so the first listing on a device goes through everything that was ever saved or removed there. What it has listed is kept, and the next listing asks only for what has changed since, in one request. From 200 changes on it is also kept on disk, for the next launch: record names in the app's caches folder, no values.

Measured on an iPhone with 900 keys, a listing takes about 0.4 seconds. The first one ever takes 2.5, and the first one after a restart of the app about 1.

[`migrate()`](../store.md#migration), `clear()` and `getAllItems()` list the keys the same way.

## Custom zones

Zones of your own are native only. Over REST the client uses the [zone of the key-value records](#where-the-records-are), and the default zone for assets.

```ts
import { cloudKitZones } from 'react-native-cloud-sync'

await cloudKitZones.create('Projects')
const zones = await cloudKitZones.list()
await cloudKitZones.remove('Projects')
```

## Assets

For anything above the 1 MB record limit: images, audio, exports. Natively the file streams from disk as a `CKAsset` and is never held in memory.

```ts
import { cloudKitAssets } from 'react-native-cloud-sync'

const unsubscribe = cloudKitAssets.onProgress(
  ({ recordName, bytesTransferred, bytesTotal }) => {
    setProgress(bytesTransferred / bytesTotal)
  }
)

await cloudKitAssets.save({
  recordName: 'avatar',
  fieldName: 'image',
  fileUri: localPath,
})

const path = await cloudKitAssets.fetch({
  recordName: 'avatar',
  fieldName: 'image',
  destinationUri: `${documentsDir}/avatar.png`, // required on Android/web, see below
})
// null when the record or field does not exist.

await cloudKitAssets.remove({ recordName: 'avatar' })
// Deletes the record with everything on it. One that is not there is not an error.
```

Progress is reported per record, so concurrent transfers can be told apart. Assets are an explicit API; the [store facade](../store.md) does not route to them.

Rules:

- `recordName` must not start with the [reserved](#records) `rncs-enc.` prefix; `save`, `fetch` and `remove` reject it with `ERR_INVALID_KEY`
- What you ask for last stays, whether you await the calls or not: a `save` or `remove` waits for the earlier ones of the same record and field. One that had to wait is not sent when another account has signed in meanwhile; it rejects with `ERR_CANCELLED`
- A `fetch` rejects with `ERR_CANCELLED` when another account has signed in by the time the file is here. Natively it has been written to `destinationUri` by then
- If you gave `save` a `recordType`, give `fetch` and `remove` the same one. Over REST `fetch` rejects a record of another type with `ERR_INVALID_KEY`; natively the type is not looked at
- Natively, `fileUri` and `destinationUri` must be an absolute path or a `file://` URL. Anything else rejects with `ERR_INVALID_KEY` before the transfer starts. `#` and `?` are part of the file name
- Natively, `destinationUri` must name a file. An existing file is replaced; a directory is never deleted (the call rejects). A symlink is replaced as a link; its target is left alone.
- Without `destinationUri` (native only), the file lands at `tmp/rncs-asset-<hash>`, one stable name per zone, record and field. iOS may clear it at any time; copy it somewhere permanent.
- Over REST, CloudKit's asset upload and download URLs must be HTTPS. Anything else rejects with `ERR_UNKNOWN` and `serverErrorCode: 'UNTRUSTED_URL'`.

### On Android and web

`save` and `fetch` use CloudKit Web Services' asset protocol: request a single-use upload URL, POST the bytes, attach the returned descriptor to the record. As a result:

- **15 MB per asset, hard limit.** This is the Web Services ceiling (native `CKAsset` allows 50 MB). Oversized files reject locally with `ERR_PAYLOAD_TOO_LARGE`; use [`googleDriveFiles`](google-drive.md#large-files) for bigger files.
- **Needs a file adapter.** Local files go through the same adapter as [`googleDriveFiles`](google-drive.md#large-files). One `configureGoogleDriveFiles(adapter)` call covers both, even if you never use `googleDrive`
- **`destinationUri` is required on `fetch`.** REST has no temporary directory to fall back to, so omitting it rejects with `ERR_UNSUPPORTED_PLATFORM`.

Native only, rejecting with `ERR_UNSUPPORTED_PLATFORM` over REST: a custom `zoneName` ([zones of your own are native only](#custom-zones)), for `remove` too. A REST transfer can't be stopped once it runs, see [cancelling](#cancelling-a-transfer).

### Backup/restore helper

`cloudKitBackup` wraps `cloudKitAssets` for a single named blob (a database export, an archive) and reports progress as a fraction:

```ts
import { cloudKitBackup } from 'react-native-cloud-sync'

await cloudKitBackup.save(dbPath, {
  onProgress: ({ fraction }) => setUploadProgress(fraction),
})

const restoredPath = await cloudKitBackup.restore({
  onProgress: ({ fraction }) => setDownloadProgress(fraction),
})
// null when nothing has been backed up yet

await cloudKitBackup.remove()
// Deletes the backup. A save of it that is still running is cancelled first, or waited for over REST.
```

All three default to `recordName: 'backup'`, `fieldName: 'file'`. Override them to keep more than one backup.

`save` stores the byte count next to the asset, so `restore` (even on another device) reports real progress from the first callback.

Platform behavior matches `cloudKitAssets`, including the 15 MB cap on Android/web (use [`googleDriveFiles`](google-drive.md#large-files) for larger exports) and the required `destinationUri` there. [Recipes](../recipes.md#cross-platform-large-file-backup) wraps both behind one function.

## Availability and account state

```ts
// False when not signed in, restricted, or no container is declared.
if (!(await cloudKit.isAvailable()))
  return

const status = await cloudKit.getAccountStatus()
// 'available' | 'noAccount' | 'restricted'
// 'temporarilyUnavailable' | 'couldNotDetermine'
```

Natively you get all five [`CKAccountStatus`][ckstatus] states:

- `temporarilyUnavailable`: retry silently
- `noAccount`: prompt the user
- `couldNotDetermine`: do nothing yet

Without a [declared container](#setup-on-apple-platforms), `getAccountStatus()` rejects with `ERR_CONTAINER_MISCONFIGURED` and `isAvailable()` resolves false.

REST has no account-status endpoint: `getAccountStatus()` reports `available` while there is a web auth token, `noAccount` otherwise. A token CloudKit has refused counts as none: `getAccountStatus()` is `noAccount` and `isAvailable()` is `false` until the app has another one, so a [store](../store.md) sends nothing with it and its calls reject with `ERR_NOT_SIGNED_IN`. CloudKit is asked about the same token again after 5 minutes.

### Who is signed in

```ts
const account = await cloudKit.getAccountId?.()
```

The [store](../store.md#account-switches) uses this to keep one user's queued writes out of another user's database.

Natively it is the device's own record of the iCloud account, the same id [`icloudKV`](icloud-kv.md#reacting-to-an-apple-id-switch) reports. It needs no network, so a write that fails offline still knows whose it is. The id is a hash: it stays the same for one account on this device, does not say who that is, and is `null` when nobody is signed in.

Over REST a web auth token does not say whose it is, so the client asks CloudKit for the user record name behind it, once per sign-in. That needs the network. A write that fails offline before the answer is there [waits until it is known](../store.md#what-happens-to-the-queue) whose it is.

If your app knows who is signed in, pass `getAccountId` to `configureCloudKit` (or `createCloudKitProvider`): any id that stays the same for one Apple ID and differs for another, for example your own user id, or `null` when nobody is signed in. It is saved with the queued writes, so an email address is a poor choice. It is used instead of asking CloudKit, so the id is there offline too. Add it before the first release that queues writes: your id differs from CloudKit's, so writes queued under the other one are dropped once.

## Errors specific to CloudKit

| Code | Cause |
|---|---|
| `ERR_AUTH_EXPIRED` | REST `AUTHENTICATION_REQUIRED` / `AUTHENTICATION_FAILED`; `onAuthExpired` fires, once per token |
| `ERR_CONTAINER_MISCONFIGURED` | No declared container natively; a request CloudKit rejects as invalid (native `invalidArguments`, REST `BAD_REQUEST`); REST `ZONE_NOT_FOUND` when the [zone](#where-the-records-are) is still missing after the client made it; or REST `ACCESS_DENIED` (the user lacks rights to the record type, zone or database, set by security roles in the Console). Not an auth failure: `onAuthExpired` does not fire |
| `ERR_ACCOUNT_UNAVAILABLE` | `CKError.accountTemporarilyUnavailable` |

When a single-record native write or fetch fails inside a `partialFailure`, you get the record's own error (quota, size limit, conflict) with its `retryAfterMs` and `serverValue`, not `ERR_UNKNOWN`. See [Error handling](../errors.md).

## Events

```ts
cloudKit.onAccountChange?.(({ identityChanged }) => {
  if (identityChanged) clearUserScopedCaches()
})
```

Native only. Over REST nothing reports a sign-in or a switch, so there `cloudKit.onAccountChange` is `undefined`, hence the `?.`. `identityChanged` is true when another iCloud user signed in. Subscribing looks the current user up, and the last one seen is remembered across launches, so a switch is recognised even when the app has not reached CloudKit since it started.

`cloudKitEncrypted.onAccountChange` reports the same events: it is the same iCloud account.

With `identityChanged: false` the `status` is CloudKit's own; a change of the key-value store's status is reported by [`icloudKV`](icloud-kv.md#availability-and-account-state) only. That another user signed in is reported by whichever of the two noticed first, with its status, so such an event can carry the key-value store's. CloudKit's own status follows in an event of its own; call `getAccountStatus()` if you need it right then.

`cloudKit.onRemoteChange` is `undefined` on every platform: see [account switches](../store.md#account-switches).

## The constraint on Android and web

A `ckWebAuthToken` expires after **30 minutes**, or **2 weeks** if "Keep me signed in" was ticked. Apple documents no refresh, and there is no other auth mode:

- A **server-to-server key reaches only the public database.** Apple: *"Use a server-to-server key to access the public database of a container as the developer who created the key."*
- **Sign in with Apple cannot bootstrap it.** Per Apple DTS: *"The unique user identifiers for Sign in with Apple and CloudKit are not linked."*

Interactive sign-in is the only mechanism. Design around it:

- treat CloudKit on Android as a deliberate import/export
- handle `ERR_AUTH_EXPIRED` by prompting for sign-in, not retrying. `onAuthExpired` is called once per token CloudKit refuses, not for every request and not on a timer, so offer the sign-in from your own UI as well
- writes waiting in [the outbox](../store.md#the-outbox) are kept while nobody is signed in, and sent after the next sign-in to the same account
- use `googleDrive` for continuous background sync there

The REST path needs no crypto (two query parameters on a `fetch`), so it avoids the missing-`crypto` problem that blocked earlier CloudKit JS attempts in React Native.

[ckdb]: https://developer.apple.com/documentation/cloudkit/ckdatabase
[ckrecord]: https://developer.apple.com/documentation/cloudkit/ckrecord
[ckzone]: https://developer.apple.com/documentation/cloudkit/ckrecordzone
[ckasset]: https://developer.apple.com/documentation/cloudkit/ckasset
[ckws]: https://developer.apple.com/library/archive/documentation/DataManagement/Conceptual/CloudKitWebServicesReference/index.html
[ckauth]: https://developer.apple.com/library/archive/documentation/DataManagement/Conceptual/CloudKitWebServicesReference/SettingUpWebServices.html
[cklimits]: https://developer.apple.com/library/archive/documentation/DataManagement/Conceptual/CloudKitWebServicesReference/PropertyMetrics.html
[console]: https://icloud.developer.apple.com/dashboard/
[ckstatus]: https://developer.apple.com/documentation/cloudkit/ckaccountstatus

## Batching

The store's [batch operations](../store.md#batch-operations) are real batches on both paths:

```ts
await store.multiGet(['a', 'b', 'c'])     // one request
await store.multiSet(entries)             // one request per 200 records, or per 2 MB
```

Calls for single keys are gathered into batches too:

- Those made in the same turn go out together: a `Promise.all` over `setItem`, or a screen full of hooks
- Those made while earlier ones are on their way wait for them and go out together after that. Natively up to 3 reads and 1 write are on their way at a time, over REST one request

So many keys at once cost a few requests, not one each. Measured on an iPhone, 50 `setItem` calls at once take about 1 second and 50 `getItem` calls 0.5. With a request for each of them it was 36 and 7.

Awaiting one key before asking for the next gathers nothing. The last call for a key wins, whatever was gathered. A call that had to wait is not sent when another account has signed in meanwhile; it rejects with `ERR_CANCELLED`.

Batched writes use `atomic: false`: a batch is a convenience, not a transaction, so one oversized record does not discard the other 199. Records that failed are listed in the error's [`failures`](../errors.md#batches).

Natively a batch is one CloudKit operation per 200 records or 1.5 MB, split further when CloudKit says it is too large. Reads ask for the value alone, so an [asset](#assets) stored on the same record is not downloaded with it.

## Concurrent writes

The default is last-write-wins (native `savePolicy = .changedKeys`, REST `forceUpdate`), so two devices writing the same record agree instead of one failing on a change-tag mismatch.

Conditional writes (save only if the record is unchanged since you read it) are not part of the public API yet. To avoid losing a concurrent edit, store data that merges cleanly, for example one record per item instead of one big document.

## Cancelling a transfer

```ts
const cancelled = await cloudKitAssets.cancel({ recordName: 'avatar', fieldName: 'image' })
await cloudKitBackup.cancel()                            // the default backup record
```

Transfers are identified by record and field (the same pair `onProgress` reports), not by a handle. The cancelled call rejects with `ERR_CANCELLED`; `isCancelled(e)` recognises it, and it should not be shown as an error.

A `save` that still waits for an earlier one is cancelled too, and never starts. Over REST that is all `cancel` can do: a transfer that runs goes on to its end, and `cancel` resolves `false`.
