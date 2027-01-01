# Changelog

## 0.7.1 - 2027-01-01

CloudKit records saved by 0.6.0 and earlier can be read again. Rebuild the native app: the JavaScript calls a new native method.

### Added

- `cloudKitDefaultZone`, a provider for the key-value records that `cloudKit` kept in CloudKit's default zone up to 0.6.0. Bring them over with `migrate()`, or go on using them while your users still have an older version of the app on another device. See [how to bring them over](docs/troubleshooting.md#cloudkit-values-saved-by-an-earlier-version-are-not-found)

## 0.7.0 - 2026-12-27

Many fixes for lost data and for devices that several people use, and much faster CloudKit. On an iPhone, 50 single CloudKit saves made at once take about 1 second. Sent one by one they took 36.

Before you update:

- Rebuild the native app: the JavaScript calls new native methods
- CloudKit key-value records saved by earlier versions are no longer read, see the first breaking change. If your app needs them, see [how to bring them over](docs/troubleshooting.md#cloudkit-values-saved-by-an-earlier-version-are-not-found)
- If you copied the Google Drive file adapter from the docs, copy [the new one](docs/providers/google-drive.md). The old one could empty a file in Google Drive on Android
- Read the breaking changes below. Most concern which errors a call rejects with

### Breaking changes

- `cloudKit` and `cloudKitEncrypted` keep their key-value records in a record zone named `RNCloudSync` instead of the default zone, natively and over REST. Records saved by earlier versions stay in the default zone and are no longer read. The first save makes the zone, so there is nothing to set up. Assets and backups are not affected
- `cloudKit.removeItem()` no longer deletes the record of an asset or a backup, and `getAllKeys()` no longer lists it: they are in different zones now. Use `cloudKitAssets.remove()` and `cloudKitBackup.remove()`
- `cloudKit.onAccountChange` and `cloudKitEncrypted.onAccountChange` are `undefined` on Android and web, where nothing reports a sign-in or a switch. They used to be subscriptions that never fired
- `multiSet` and `multiRemove` no longer stop at the first failed key. The other keys go through, also when it is the `codec` that refuses one of the values, and the error lists the failed ones in `failures`
- `clear()` rejects when a provider could not list its keys, and names in `failures` the ones that could not be removed
- `outboxMaxAttempts` has no limit by default. It was 12, so a server that was down, a rate limit or a network that let nothing through lost everything queued after half an hour. Queued writes are kept for `outboxMaxAgeMs`, 7 days. If you set a limit, being offline no longer counts towards it
- `autoFlush` also flushes once, 2 seconds after the store is created
- CloudKit over REST: `getAccountStatus()` is `noAccount` when there is no web auth token. `INTERNAL_ERROR`, `ZONE_BUSY` and HTTP 5xx are `ERR_RATE_LIMITED`, so they are retried
- `icloudKV` rejects empty keys and keys above 64 bytes with `ERR_INVALID_KEY` instead of passing them to iOS
- A token Google Drive answered HTTP 401 for, or one CloudKit over REST refused, counts as no token: `isAvailable()` is `false` and `getAccountStatus()` is `noAccount` until the app supplies another one. Meanwhile a store goes on with the next provider, as after a sign-out, or rejects with `ERR_NOT_SIGNED_IN` instead of `ERR_AUTH_EXPIRED` where there is none. `onAuthExpired` is called once per refused token instead of once per refused request
- `GoogleDriveUploadSession` has new fields `hashedBytes`, `hash` and `accountId`; store it whole. An upload session saved by an older version starts over
- `icloudKV` no longer reports `identityChanged: true` for a sign-out or for the same iCloud account coming back
- `icloudKV.onAccountChange` and `cloudKit.onAccountChange` no longer pass on each other's status changes, so `useAccountStatus(icloudKV)` no longer shows a CloudKit status. That another iCloud user signed in still reaches both. For `cloudKit` that event can carry the key-value store's status when the store noticed first; CloudKit's own follows in a separate event
- `fileUri` and `destinationUri` must be an absolute path or a `file://` URL on iOS. Anything else, such as an empty string or a relative path, rejects with `ERR_INVALID_KEY`
- iCloud Drive `save` no longer puts a file in place of a folder, and `remove` no longer deletes a folder, including one the app saved itself. Both reject with `ERR_INVALID_KEY`
- The config plugin stops the prebuild when an option has the wrong type, such as `"false"` instead of `false`
- The config plugin keeps a `com.apple.developer.ubiquity-kvstore-identifier` that the app sets itself. If you set one and released the app with an earlier version of the plugin, the app moves to another key-value store: remove your setting to stay with the one in use
- A call that is running when another user signs in rejects with `ERR_CANCELLED`, reads as well. A write is still finished at the providers whose user has not changed, and resolves when one of them has taken it. Google Drive and CloudKit over REST reject with `ERR_ACCOUNT_UNDETERMINED` when the token was replaced meanwhile and they cannot tell whose it is
- `useCloudItem`, `useCloudItems`, `useCloudCollection` and `useQuota` start over when another user signs in. A `setValue` or `remove` that was rendered for the one before rejects with `ERR_CANCELLED`
- `multiGet` and `getAllItems()` reject when a provider could not say whether a key exists and no other one has it, and name the key in `failures`. It used to come back as `null`, as if it did not exist
- A value that is not a string is refused with `ERR_INVALID_KEY`, by the store and by every provider. What `codec` returns has to be a string too, and what a resolver returns a string or `null`; anything else rejects with `ERR_UNKNOWN`. `setItem(key, JSON.stringify(undefined))` could delete what was stored
- `sanitizeKey` ends a rewritten key with 20 characters of its SHA-256. The short hash it used could be forged, so somebody who picks a file name could have picked one that comes out as another key. Rewritten keys get new names, and values saved under the old ones are not found. `maxBytes` has to be at least 22
- Google Drive: an HTTP 403 is `ERR_AUTH_EXPIRED`, and calls `onAuthExpired`, only when the token lacks the permission. An app the administrator does not allow is `ERR_ACCOUNT_RESTRICTED`, a Drive API that is not switched on `ERR_CONTAINER_MISCONFIGURED`, a used up daily limit `ERR_RATE_LIMITED`, and anything else `ERR_UNKNOWN` with Google's reason in `serverErrorCode`
- Google Drive: the key-value calls do not fetch a file above 64 MiB. They reject with `ERR_PAYLOAD_TOO_LARGE`; raise `maxValueBytes`, or use `googleDriveFiles`
- `pendingWrites()`, `discardPendingWrites()` and `flushOutbox()` leave alone what is queued for a provider the store does not list. It waits for a store that lists the provider, for 30 days at most
- `onError` also hears of a copy that could not be read when another provider answered in its place, unless the failure passes by itself, such as being offline
- `removeItem`, `multiRemove` and `clear()` reject when a provider refuses the removal and goes on showing the key, also when another one has removed it. They used to resolve, and the key was still there
- With `mirror`, a save that one provider refuses, for example because its storage is full, resolves when another one is still to get it from the outbox. It used to reject, although the value was sent later
- A save rejects when reads would not return it, although some provider has it: one that comes earlier in `providers` did not take it, may have an older value, and is not tried again. That is so for a conflict, for any failure with `outbox: false`, and when a provider refuses to remove the older copy of a value that has outgrown it. Not with `resolve`
- A resolver also gets the values that still wait in the outbox, each right before the copy it is to replace. So one provider can be among the candidates twice

### New

- `onAuthTokenChanged` in `configureCloudKit`. CloudKit replaces the web auth token with every response, so save the new one or the user has to sign in again after a restart
- `failures` on `CloudSyncError`: the keys of a batch that failed, each with its own error
- `getAccountId` in the provider contract. Queued writes remember their account and are dropped when another one signed in, even if that happened while the app was closed
- `icloudKV.getAccountId()`: an opaque id of the iCloud account the key-value store belongs to. Natively `cloudKit` and `cloudKitEncrypted` report the same id, which the device knows without the network
- `getAccountId` in `configureCloudKit`, `createCloudKitProvider` and `configureGoogleDrive`: tells the client who is signed in, so it does not have to ask its service and knows offline too
- `getAllKeys()` of `cloudKit` and `cloudKitEncrypted` works in a container without the `recordName` index, and so do `clear()`, `getAllItems()` and `migrate()`. Natively the keys are read from the zone's change feed and the index is not used any more. Over REST the feed is read when CloudKit refuses the query. That is slower in a zone where many keys were removed, so with Android or the web the index is still worth adding before a release
- `cloudKitAssets.remove()` and `cloudKitBackup.remove()`
- `recordType` in `cloudKitAssets.fetch()`
- `cloudKitEncrypted.onAccountChange`
- Native CloudKit reports `modifiedAt`, so `resolveByModifiedAt` works on iOS
- `isDirectory` in the entries of iCloud Drive `list()`
- `maxValueBytes` in `configureGoogleDrive` and `createGoogleDriveProvider`
- `configureGoogleDriveFiles` also takes an adapter that reads and writes bytes, with `readBytes`, `writeBytes` and `appendBytes`, for libraries such as `expo-file-system`. Nothing is turned into base64 and back any more then. [The docs](docs/providers/google-drive.md#large-files) have one to copy, and an adapter with base64 goes on working
- `forCurrentAccount` in the provider contract, for a provider of your own that is not told when another user signs in
- `requestPerKey` in the provider contract, for a provider of your own whose batches take a request for every key
- The type `BatchFailure`, for the entries of `failures`
- A guide to [security](docs/security.md): what is sent where, what stays on the device, and what the app has to do

### Security

- A write that was waiting or running during an account switch no longer reaches the new account
- Every operation of a store stays with the user it began for. A read no longer mixes the values of two users, and what was listed in one account is no longer deleted in another
- Google Drive and CloudKit over REST do not say when another user signs in, so the store asks them. It then reports `identityChanged`, drops what the user before had queued, and forgets the file ids and availability it had for them
- The hooks no longer show one user's data to the next
- A CloudKit web auth token is not saved after a sign-out or another sign-in
- A write queued offline no longer goes to whoever signs in next. It carries the account its provider named earlier in that run. Google Drive and CloudKit over REST are asked afterwards whose sign-in it was made with, and the write waits until they can say it
- Another user's queued write that a newer one to the same key replaces is reported through `onDropped` as `accountChanged`. It vanished without a word
- `icloudKV` writes queued under one iCloud account no longer go to another one that signed in while the app was closed
- A write queued without an account, by an earlier version or before the provider could name one, is dropped when that provider signs out. It is also dropped when the provider names another account than the one on record and the write may be older than the switch: an earlier run left it, or the provider reports no account changes
- A flush asks for the account before every batch, so a user who changes while it runs does not receive the rest of the queue. While the provider cannot say who is signed in, the flush holds back what is queued for it, except writes without an account where none was ever on record
- CloudKit over REST names the signed-in user by asking CloudKit once per sign-in, so a write queued for one Apple ID is dropped when another one signs in. Nothing told the two apart there
- A store that uses `cloudKitEncrypted` without `cloudKit` or `icloudKV` hears that another iCloud user signed in. It had no account events at all
- Two iCloud switches within a quarter of a second count as two. The second was taken for a repeated report of the first, so what was queued between them went to the wrong account. So was a switch that a provider of your own reported right after another one
- `pendingWrites()` and `discardPendingWrites()` leave out what another user has queued, once a provider has named the one who is there now
- An interrupted Google Drive upload is not resumed into another account's Drive
- A file goes to the user who was signed in when it was saved. `googleDriveFiles`, and `cloudKitAssets` over REST, asked who that is only after reading the file, so it could reach somebody who signed in meanwhile
- CloudKit tokens are removed from the `cause` of network errors
- `clear()` also covers writes that are still queued or running, so they no longer arrive after it
- What the app saves while `clear()` or `migrate()` is running stays. `clear()` removed it when the key was there before, and `migrate()` put the older copy of the source on top of it
- Development dependencies with known vulnerabilities are updated, and CI actions are pinned to commits
- The published package is built without the shared GitHub Actions cache, which `setup-node` had switched on by itself

### Data loss

- `googleDriveFiles.save` with a path where there is no file replaced the file in Google Drive with an empty one on Android, if the app uses the file adapter from the docs. If you copied it, copy the new one, or let `statSize` throw when `new File(uri).exists` is `false`
- `cloudKitZones.create` and `remove`, and CloudKit asset and backup uploads, no longer resolve when CloudKit refused that one zone or record
- iCloud Drive `save` no longer deletes the old document before the new one is copied. A failed copy, for example on a full disk, used to delete it on every device
- Downloads no longer delete the existing file at `destinationUri` before the copy succeeds
- Google Drive: two first writes of a key at once made two files, and `removeItem` left duplicates behind that came back later
- Writes waiting in the outbox were thrown away when a flush met an expired Google Drive token, a CloudKit session that had just ended or an account that had just signed out. They now wait, without using up attempts, and are sent once the same account is back
- Google Drive: an upload resumed after the source file changed mixed both versions, and so did a download of a file replaced meanwhile
- Read repair no longer overwrites a newer write that is running or was just delivered from the outbox
- With `resolveByModifiedAt`, or a resolver of your own that reads `modifiedAt`, read repair copies nothing until every provider with timestamps has answered. The copy of an older value got a new date from the server, so it won for good over the newer value of a provider that was offline or signed out during the read
- A flush no longer drops a value that changed while the older one was being sent, and no longer deletes a newer small value after delivering a large one
- Read repair no longer brings back a key whose removal is still queued for one provider
- An older queued value no longer replaces a newer one when that provider refused the newer write, or when a flush runs during it
- A key removed while one of its providers is signed out no longer comes back when that provider signs in again, and neither does the old copy of a value that outgrew it. The removal waits for the account the same person has there: one that was signed in at the same time as the account the key was removed from
- The same holds when that provider turns the removal away because of the account, such as Google Drive with an expired token: the removal waits for it once another provider has removed the key
- Reads, listings, the hooks and `migrate()` go by the writes that are still queued. After a save without a connection they gave the old value, so a change made on top of that, such as one more element of a list, lost the save before it. A removed key was still there
- A resolver no longer misses what is still queued, and `resolveByUnion` keeps the elements in it. Read repair no longer puts an older copy with a server time in its place
- Of several writes to one key or file that are made without waiting for each other, the last one stays. An older one could be stored last when a provider was used without the store: single calls and batches of the key-value providers, `cloudKitAssets`, `cloudKitBackup`, `icloudDocuments` and `googleDriveFiles`
- A copy made by `migrate()` stays when an earlier removal of the key was still queued for the destination. The next flush deleted it, although the key was listed in `copied`
- With `mirror`, a value that one provider refuses for good no longer reads back as the older one it still has. That copy is removed once another provider has the value
- A removed key no longer comes back when the value saved after it is given up on: the removal stays in the queue
- A value that outgrows `icloudKV` without a connection reads back. The older, smaller one was read until the new one had been sent
- With `failover`, an older copy no longer shows while a key is removed or outgrows several providers at once, or for good when the app is killed during that. Such a copy is what CloudKit has of a value that was too large for `icloudKV` at first. Providers are gone through from the last to the first now
- Read repair removes a copy that the resolved value has outgrown only once another provider has that value. With `resolveByUnion`, the elements that only this copy had were lost when the save to the other provider failed
- A read finds a value that moves from one provider to another while it runs, and does not give an older one instead
- Signing out of iCloud, or back in to the same account, no longer throws away the queued writes of every provider
- Another iCloud user signing in no longer throws away what is queued for Google Drive, for CloudKit over REST, or for a provider of your own that names its account or reports its switches
- An `outboxStorage` that throws, or answers with a promise, no longer loses queued writes. They stay in memory, `onError` hears of it, and the next flush tries the storage again. If it cannot be read when the app starts, because the phone is locked for example, what an earlier run had queued is added once it can be, below anything newer
- With `outbox: false`, what an earlier run has left in `outboxStorage` no longer goes on top of a newer save, and does not bring back a removed key
- A write queued for a provider that is not registered yet waits for `registerProvider` instead of being dropped by the first flush
- A queued write no longer waits for ever because the clock of the device was ahead when it failed
- `resolveByUnion` keeps every element that `key` has no id for. It took them all for one and kept the first
- With three providers, a value that outgrows the middle one no longer reads back as its old version
- A large value that is only queued no longer causes the stored copy to be deleted
- Google Drive: `save` could report success although the file had been removed since the first attempt, or replaced by another device
- What `getAccessToken` or `getAuthToken` rejects with counts as nobody being signed in, or as being offline when the network is missing. It was an `ERR_UNKNOWN` during a call, so what was queued for a user who signed out while it was being sent was thrown away
- CloudKit over REST: `cloudKitAssets.save` could store the beginning of a file as the whole of it, when the file adapter read less than it was asked for
- CloudKit over REST: a save or removal that CloudKit left out of its answer counted as done. It rejects with `ERR_UNKNOWN`
- CloudKit over REST: a list of keys that broke off counted as the whole list, so `migrate()` could leave keys behind without a word. It rejects with `ERR_UNKNOWN`
- Google Drive: `save` could report success although Drive had stored nothing of the file, or not all of it. What had been sent counted as stored when Drive did not say how much it had. Only its own confirmation ends an upload now
- Google Drive: a file replaced just before its download could arrive cut short
- Native `getAllKeys()` no longer leaves out records it could not read, so `migrate()` does not skip them silently
- iCloud Drive `save` of a symbolic link stores the file it points at. It used to store the link, without the content
- Native CloudKit batches and `icloudKV` listings keep two keys apart that differ only in how Unicode spells an accented letter. A batch save stored one of them, with the value of the other

### Performance

- CloudKit gathers calls for single keys into batches: those made in the same turn, and those made while earlier ones are on their way. A `Promise.all` over `setItem`, a screen full of hooks, `mirror` mode and an asynchronous `codec` all gain from it. Measured on an iPhone, 50 saves at once take about 1 second and 50 reads 0.5. With a request for each of them it was 36 and 7
- Native CloudKit keeps what `getAllKeys()` has listed, on disk as well, and asks only for what has changed since. Measured on an iPhone with 900 keys, that takes about 0.4 seconds, 2.5 the first time and about 1 after a restart of the app
- CloudKit batches are several times faster in the new record zone. Measured on an iPhone: 200 records saved in about 1.5 seconds instead of 17, and deleted in 8 instead of 25
- A native CloudKit operation carries at most 200 records. A batch of several hundred deletes could take the whole two minutes an operation is given
- Native CloudKit and `icloudKV` batches are one native call instead of one per key
- Google Drive batches share one listing per 50 keys and run several requests at a time. Calls for single keys made at the same time share it too, and reading a key again takes one request instead of two
- Google Drive: three saves or removals run at a time, however many single calls are made at once. All of them went out together, although Drive takes only about three a second for long
- `flushOutbox` and `migrate` send batches, and reads with `resolve` ask all providers at once
- Reading a CloudKit value no longer downloads an asset stored on the same record
- CloudKit over REST writes in one request instead of two
- CloudKit over REST writes a downloaded asset to the file in pieces, not as one string of its whole content
- Google Drive polling skips this device's own changes and stops in the background
- `usePendingWrites` re-renders only when the queue changes
- A failed flush writes the queue to storage once per batch, not once per entry
- Read repair leaves a provider without room alone for five minutes instead of trying again with every read

### Fixes

- Native CloudKit calls time out after 2 minutes instead of 7 days, `cloudKitZones.list()` included. Asset and backup transfers have no limit as a whole
- A value that is not there is `null` on the New Architecture too. `getItem` of `cloudKit`, `cloudKitEncrypted` and `icloudKV`, `cloudKitAssets.fetch` and the iCloud Drive `fetch` could resolve `undefined`
- A request CloudKit rejects as invalid is `ERR_CONTAINER_MISCONFIGURED` with CloudKit's own message instead of `ERR_UNKNOWN`
- `flushOutbox()` lists in `dropped` every write dropped while it ran, also the ones dropped on finding out who is signed in
- A provider whose `getAccountId` throws, or answers without a promise, no longer stops writes and flushes
- A write that is queued because of a rate limit waits for as long as the server has asked. The first retry went out with the next flush, however soon that was
- CloudKit over REST: an asset saved with a `recordType` of your own could not be fetched. Pass the same `recordType` to `fetch`
- iCloud Drive `fetch` could wait for its whole timeout after the file had already arrived
- `getAllKeys()` is empty, not an error, before the first CloudKit record is saved
- CloudKit reports `identityChanged` in apps that use neither iCloud Drive nor the key-value store, also when the first user lookup after the switch fails, and when the app has not reached CloudKit since it started
- `file://` URIs with unescaped spaces, `#` or `?` name the right file on iOS. A download to `db.sqlite#export.json` used to replace `db.sqlite`
- The Google Drive file adapter in the docs awaits its reads and writes. If you copied the earlier one and use a recent `expo-file-system`, add the `await`s
- Request timeouts cover the response body, not only the headers
- `timeoutMs` of `configureCloudKit` and `configureGoogleDrive` also covers the functions of the app: a `getAccessToken` that never answers, or a sign-in the user leaves open in `onAuthExpired`, no longer holds up every call after it
- Google Drive: the app is asked for one token at a time. The Google sign-in library for Android refuses a second question while one is open, with `ASYNC_OP_IN_PROGRESS`, and that counted as signed out
- A `getAccessToken` or `getAuthToken` that rejects because the network is missing is `ERR_NETWORK_UNAVAILABLE` instead of `ERR_NOT_SIGNED_IN`, so the write is queued
- `googleDriveFiles.save`, and `cloudKitAssets.save` and `cloudKitBackup.save` over REST, failed on Android for every file. React Native does not send bytes there without a content type. With the `fetch` of recent Expo versions Google Drive was not affected
- `googleDriveFiles.fetch` works on React Native 0.71
- Google Drive: a large upload goes on for as long as Drive gets more and more of it, also where the connection is too slow for a whole chunk. Two failed requests in a row used to end it
- Google Drive: a download goes on after a failed request, in smaller pieces where a whole chunk does not arrive in time. One used to end it
- CloudKit over REST: an asset may take as long as it needs, up or down. A transfer was given up after 30 seconds, however much had arrived. Now it is when nothing moves for that long
- Google Drive: one failed request at the start of a `save` no longer throws away what was uploaded before the app was restarted
- Google Drive: cancelling a transfer takes effect at once, not after the chunk that is on its way
- Google Drive: a file that another device deletes while it is downloaded is `null`, as if it had not been there. It was an `ERR_UNKNOWN`
- Google Drive: a listing of more than one page failed on React Native before 0.80
- Google Drive: a second file with the same name, made by another device, is noticed after 5 minutes at most. The id of the first one was used until the app restarted
- Google Drive: a `sessionStore` that fails no longer fails the upload
- `googleDrive.onRemoteChange` goes on for the new user after an account switch
- CloudKit over REST: the answers of the server that holds the assets no longer count as answers about the sign-in. HTTP 429 and 5xx from it are `ERR_RATE_LIMITED`, the rest `ERR_UNKNOWN`
- `useCloudItems` no longer crashes the screen on a value that does not parse
- `useCloudItem` shows the value again when its removal was refused, and the hooks no longer keep an old value after switching key or store and back during a write
- `useCloudItems` stays `loading` until the first values are there, also when the key list changes meanwhile
- `useCloudCollection` stays `loading` until its first values are there, reports a failed listing in `error`, and never shows keys of the previous prefix
- A signed-out answer is not remembered, so the first call after signing in works
- Signing out of Google Drive or CloudKit over REST counts from the next call on. For up to 3 seconds a save with `failover` was refused with `ERR_NOT_SIGNED_IN`, although the next provider could have taken it
- `googleDrive.onRemoteChange` works when added before `configureGoogleDrive`, and reports files deleted for good elsewhere
- One listener that throws no longer stops the others
- A provider of your own whose `onAccountChange` or `onRemoteChange` throws no longer keeps the store from hearing the other providers. `onError` hears of it
- When the clock of the device is set back, the store goes on asking every 3 seconds whether a provider is there. What it had found out before was used until the clock had caught up
- Errors of a provider made with a `name` of its own, such as a second Drive account, carry that name in `provider`. They said `googleDrive` or `cloudKit`
- Old architecture: `onRemoteChange`, `onAccountChange` and transfer progress work. Subscribing threw an error, and no native event reached JavaScript
- Events that fire before the first listener is added are delivered when it is added. On the New Architecture they were lost
- An argument of the wrong type, such as a number for a key, rejects with `ERR_INVALID_KEY` on iOS instead of crashing the app
- The asset field names `etag`, `modifiedByDevice`, `changedKeys` and `allTokens`, which CloudKit reserves, reject with `ERR_INVALID_KEY` instead of crashing the app
- CloudKit asset and backup transfers run at the same priority as other calls, so iOS no longer holds them back, for example in Low Power Mode
- Native events no longer stop until the next reload when the old module is taken down late
- The config plugin uses the `expo/config-plugins` of the app's own `expo`, now an optional peer dependency. Where a package manager does not hoist, the prebuild failed with `Cannot find module '@expo/config-plugins'`
- CloudKit over REST: a failed record in a batch read is an error, not `null`
- CloudKit over REST: an answer to an old session no longer signs out the new one or marks it unavailable
- `onAuthExpired` is called once per refused token. It was called for every refused request: several times for one store operation on Google Drive, and again every time a store asked whether CloudKit over REST was there
- A token that was refused is no longer sent again and again. A store sends nothing to Google Drive or to CloudKit over REST until the app has another token, and asks about the old one once in 5 minutes at most. `googleDrive.onRemoteChange` stops polling meanwhile; it used to send a request, and call `onAuthExpired`, every 30 seconds
- A flush stops for a provider that turns the account away instead of sending the rest of the queue to it, one write at a time
- Google Drive: a file that got shorter during its download is downloaded again instead of failing
- Two downloads of the same CloudKit asset at once both finish. `cancel` stops all transfers of that record and field
- `getAllItems()` and `clear()` work with keys saved before a stricter provider was added
- `multiGet` no longer fails because of one value that cannot be decoded, if another provider has a good copy
- One key that a provider cannot read no longer hides the rest of a batch: the store asks again without it, and `useCloudItems` shows the others
- A read that fails because every provider failed rejects with their error. `multiGet` used to say `ERR_NOT_SIGNED_IN`
- `dispose()` forgets the listeners, and a store can be used after it
- `useCloudItem`, `useCloudItems` and `useCloudCollection` start over when they get another store, and read again when the same user is signed in again
- `usePendingWrites` reads the queue again when the account changes, also with `0` as its interval
- `useAccountStatus` starts over when it gets another provider
- A remote change during a write no longer leaves the old value on screen, and no longer sets `loading`
- `refresh`, `setValue` and `remove` of `useCloudCollection` keep their identity between renders
- `useCloudCollection` drops a removed key at once, and brings it back with its value if the removal is refused
- `useCloudItems` and `useCloudCollection` drop an error once nothing is listed that it could be about
- `useCloudItems` and `useCloudCollection` read again when a screen hidden with React's `Activity` is shown, and `useCloudItem` does so without setting `loading`
- `useAccountStatus` drops the error of a failed query when an account event brings the answer

## 0.6.0 - 2026-11-20

No changes to the library code. This release updates the README shown on npm.

### Documentation

- The Stream sponsor block and its logo are removed from the README

## 0.5.3 - 2026-11-18

No changes to the library code. This release updates the README shown on npm.

### 📚 Documentation

- The README and the package homepage link the docs site without a trailing slash

## 0.5.2 - 2026-11-18

No changes to the library code. This release updates the README shown on npm.

### 📚 Documentation

- The author line links to the hire page at its new address, without a trailing slash
- The note about the author's app is gone from the Authors section

## 0.5.1 - 2026-11-18

No changes to the library code. This release updates the README shown on npm.

### 📚 Documentation

- README documentation links and the package homepage go straight to kesha-antonov.com
- The author line links to the author's site, and the app block is gone from the README

## 0.5.0 - 2026-11-06

### Breaking changes

- iOS: no `iCloud.<bundle id>` fallback. The CloudKit container comes from `RNCloudSyncContainerIdentifier` in Info.plist (the plugin writes it when `cloudKit` is on). Without it CloudKit calls reject with `ERR_CONTAINER_MISCONFIGURED` and `isAvailable()` is false, instead of crashing a KV-only app.
- `cloudKitEncrypted` stores records as `rncs-enc.<key>`, so it no longer collides with `cloudKit`. Old encrypted records are not migrated. `cloudKit` rejects keys with that prefix.
- `sanitizeKey` appends a hash to every rewritten key, so distinct keys never collide. Previously sanitized keys get new names.
- In `failover` mode, deletes remove the key from every provider.
- `icloudKV.getAccountStatus()` reports only `available` or `noAccount` on iOS, and `couldNotDetermine` elsewhere instead of rejecting.
- CloudKit `ACCESS_DENIED` is `ERR_CONTAINER_MISCONFIGURED` and no longer calls `onAuthExpired`. Drive 5xx errors are retryable.
- `ResolveFn` has an optional `usesModifiedAt`. Batch reads resolve with server timestamps and run read repair, like `getItem`.
- `autoFlush` only flushes while the app is active. On the Legacy Architecture, events with no JS listener are dropped.
- `cloudKitEncrypted` failed writes are queued in memory only, never in `outboxStorage`, so they are lost on restart. Entries an older version persisted are moved to memory and removed from storage.
- CloudKit reads reject with `ERR_INVALID_KEY` when the record under that name has a different record type.
- `cloudKitAssets.save`/`fetch` reject record names starting with `rncs-enc.`.
- The default native asset download path is `tmp/rncs-asset-<hash>`, no longer derived from the record name.
- `base64ToBytes` throws a `TypeError` on invalid input.
- The config plugin rejects a `containerIdentifier` that is not `iCloud.<reverse-dns>`.

### Security

- Google Drive: the token is only sent to `https://www.googleapis.com` or `https://<host>.googleapis.com/upload/`. Other URLs (a tampered `sessionStore` entry, a `Location` header) are refused with `serverErrorCode: 'UNTRUSTED_URL'`; an untrusted stored session starts fresh. Multipart boundaries are random and never occur in the body.
- CloudKit REST: a lookup never returns a differently named record, and asset URLs must be HTTPS (`UNTRUSTED_URL`).
- Server `Retry-After` / `retryAfter` is clamped to 0 to 1 hour.
- `__proto__` and `constructor` are ordinary keys in `getAllItems` and `useCloudItems`.
- iOS: invalid CloudKit record names, zone names, record types and field names reject with `ERR_INVALID_KEY` instead of crashing the app.
- iOS: asset and iCloud Drive fetches refuse a directory as destination (a symlink replaces only the link), and saving or fetching a document onto itself is a no-op instead of deleting it. `icloudDocuments.fetch` rejects a NaN or negative `timeoutMs` and caps it at 1 hour.
- Release: build and publish are separate jobs; the publish job only publishes the packed tarball, so no install scripts run while the OIDC token exists. The release tag must match `package.json`.
- Dev dependency advisories fixed via yarn `resolutions`; `deepmerge` (low) has no patched release.

### Fixes

- Store: no lost or resurrected writes in `flushOutbox()`, same-key writes are serialised, read repair respects queued writes, tiering removes stale copies.
- Hooks: race fixes in `useCloudItem`, `useCloudItems`, `useCloudCollection` and `useAccountStatus`.
- Google Drive: resumable uploads resume from the right offset and retry timeouts; stale cached ids, duplicate names and change polling are handled.
- CloudKit: asset download URLs, `partialFailure` error codes, and the asset fetch promise settling twice.
- iOS: the plugin's `containerIdentifier` reaches native code; notifications no longer repeat after a JS reload; the podspec keeps React Native's C++20 settings.
- iCloud Drive: names are validated, and not-yet-downloaded files are reported and removed correctly.
- The TurboModule spec typechecks on React Native 0.88 with unchanged codegen output.

### Other

- Example app on Expo SDK 58 and React Native 0.88, which the iOS 27 SDK needs.
- The docs site and README open with an animation of a change syncing between iPhone, iPad, Mac, Android and the web.

## 0.4.0 - 2026-09-15

- **`useCloudItems` and `useCloudCollection`** - a screen backed by many keys
  otherwise calls `useCloudItem` once per row, one `getItem` and one
  `onRemoteChange` subscription each. `useCloudItems` binds a list of keys with
  a single batched `multiGet`, with a per-key ticket so a slow fetch can never
  clobber a newer write to a different key. `useCloudCollection` layers a live
  prefix-based membership index on top, for a collection stored as one key per
  record. The hooks module also gained the test coverage it had none of
- **Documentation site** at
  [kesha-antonov.github.io/react-native-cloud-sync](https://kesha-antonov.github.io/react-native-cloud-sync/),
  generated from this README so the two cannot drift apart
- **Releases publish from CI through npm trusted publishing** - the tarball
  carries provenance, and no npm token is stored in the repository
- Example app gained a Maestro UI test suite and a light "Notebook" theme

## 0.3.0 - 2026-08-22

- **`cloudKitAssets` on Android and web** - `save`/`fetch` no longer reject
  with `ERR_UNSUPPORTED_PLATFORM` there. They go through CloudKit Web
  Services' own asset-upload protocol instead: request a single-use upload
  URL, POST the bytes, attach the descriptor it returns to the record.
  Capped at 15 MB per asset - CloudKit Web Services' own ceiling, not one
  this package chose - so oversized files reject locally with
  `ERR_PAYLOAD_TOO_LARGE` before any request goes out; use `googleDriveFiles`
  for anything bigger there. Reads/writes the local file through the same
  adapter `configureGoogleDriveFiles` already sets up, so nothing new to
  configure if you're already using Drive. Progress is real, via
  `XMLHttpRequest` rather than `fetch`, which exposes no upload-progress
  events in React Native. `cloudKitBackup` gets this for free, since it's
  built on `cloudKitAssets`. Custom zones, `fetch`'s temporary-directory
  fallback, and `cancel()` remain native-only.
- **`configureGoogleDrive({ sessionStore })`** - a resumable Drive upload
  now survives the process dying mid-transfer. Without it, a killed app has
  to restart `googleDriveFiles.save()` from byte 0, exactly as before;
  with it, the session is persisted before the first chunk goes out, and
  the next call for the same name resumes from the real server-side offset
  instead.
- **Fix:** Google Drive quota-exceeded and per-user rate-limiting are both
  signaled as HTTP 403 with an error reason string
  (`storageQuotaExceeded` / `userRateLimitExceeded` / `rateLimitExceeded`),
  not the HTTP 507 this package used to check for quota. A user out of
  Drive storage was being misclassified as `ERR_AUTH_EXPIRED` and wrongly
  prompted to reconnect their account rather than told to free up space.

## 0.2.0 - 2026-08-20

- **`resolveByUnion`** - a resolver for JSON arrays where two devices adding
  *different* elements between syncs should both survive, rather than one
  write clobbering the other (a list of favorited item ids, dismissed-tip ids).
  `resolveByTimestamp` and `resolveByModifiedAt` pick one candidate whole;
  this instead merges every candidate's array, deduplicated and ordered by
  first appearance, with a `key` option for deduplicating arrays of objects.
  Deletions do not propagate - a plain array has no tombstones - and a
  candidate that is not a JSON array is dropped rather than treated as empty.

## 0.1.0 - 2026-08-20

First release.

### ✨ Features

- **`cloudKitEncrypted`** - CloudKit's own end-to-end encryption, via
  `CKRecord.encryptedValues`. Values are encrypted on device with a key from the
  user's iCloud Keychain, so Apple stores ciphertext and holds no key, and there
  is nothing for the app to manage. Apple platforms only, permanently: the key
  never reaches Apple's servers, so CloudKit Web Services cannot decrypt either.
  Writes to its own record type (`EncryptedKVBlob`) because CloudKit records
  encryption in the schema, so it cannot share `cloudKit`'s.
- **`destinationUri` on `cloudKitAssets.fetch` and `cloudKitBackup.restore`.**
  They used to write into the app's temporary directory under a name derived
  from the record - which iOS may reclaim, and which the user cannot reach - so
  there was no way to fetch a backup somewhere it could be handed to a share
  sheet or a "Save to Files" flow. `googleDriveFiles.fetch` and
  `icloudDocuments.fetch` already took a destination; these now match. Parent
  directories are created.
- **`store.getAllItems()`** - keys and values as one object, the shape every
  key-value library being migrated from exposes and the one a debug screen or
  a data export actually wants.
- **`icloudKVGetAllItems()`** - every key and value in the iCloud key-value
  store in one bridge hop, rather than `getAllKeys()` plus a read per key. Not
  on the provider contract, because no other backend can do it without fetching
  every record.
- **`icloudDocuments`** - files in the user's own iCloud Drive, visible in
  Files.app. The one thing no `CKRecord` or `CKAsset` API can do: a `CKAsset`
  lives in a private database the user cannot see, open or share. Apple
  platforms only, since iCloud Drive has no REST surface. The config plugin
  gains `iCloudDocuments`, which writes both the `CloudDocuments` entitlement
  and the `NSUbiquitousContainers` Info.plist entry that makes the folder
  actually appear.
- **Batch operations** - `multiGet`, `multiSet`, `multiRemove` and `clear` on
  the store, and `getRecords`/`saveRecords`/`deleteRecords` on the CloudKit REST
  client. `/records/lookup` and `/records/modify` have always taken arrays, so
  reading 200 keys was 200 round trips and 200 chances to be throttled.
- **React hooks**, from `react-native-cloud-sync/hooks`: `useCloudItem`,
  `useAccountStatus`, `usePendingWrites`, `useRemoteChange`, `useQuota`. A
  separate entry point so the main one stays free of a React import.
- **Automatic outbox draining** - `autoFlush` flushes on app foreground and on a
  timer. Deliberately not network-aware, so the package does not force a NetInfo
  dependency on every consumer.
- **`onRemoteChange` / `onAccountChange` on the facade**, merging every
  configured provider - previously only raw providers exposed them, so the
  recommended entry point could not be subscribed to at all.
- **Google Drive change detection** - `googleDrive.onRemoteChange` polls Drive's
  change cursor, so a non-Apple platform can learn that another device wrote.
  Polling starts with the first subscriber and stops with the last.
- **`resolveByModifiedAt`** - resolves on the *server's* modification time,
  which CloudKit and Drive both report and which this package now reads. Removes
  the requirement that values be JSON carrying a timestamp field you remembered
  to update. `resolveFirstOf` composes it with `resolveByTimestamp` for a fleet
  that includes `icloudKV`, which has no per-key timestamp at all.
- **`getQuota()`** - storage usage from Drive's `about.get` and from the iCloud
  key-value store against its 1 MB ceiling.
- **Cancellation** - `ERR_CANCELLED` finally has a producer. `cloudKitAssets.cancel`
  and `cloudKitBackup.cancel` cancel a native `CKOperation`; `googleDriveFiles`
  takes an abort signal, checked between chunks so it lands during the transfer.
- **Timeouts** - `timeoutMs` on the store and on both REST clients. React
  Native's `fetch` has none of its own, so an unanswered socket hung the
  operation forever - including `isAvailable()`, which runs before everything
  else. `ERR_TIMEOUT` is retryable, so a hung write is queued rather than lost.
- **Key validation** - one key has to be an `NSUbiquitousKeyValueStore` key, a
  CloudKit `recordName` and a Drive filename at once. Illegal keys now raise
  `ERR_INVALID_KEY` before the request instead of returning as `BAD_REQUEST` ->
  `ERR_CONTAINER_MISCONFIGURED`, which sent people to look at their
  entitlements. `sanitizeKey` is exported for keys you do not control.
- **[Encryption guide](docs/encryption.md)** - what each backend already
  encrypts and under whose keys, why Drive's `appDataFolder` is obscurity rather
  than confidentiality, and how to hold your own key.
- **`codec`** - a two-way value transform, the seam for encrypting at rest.
  Drive's `appDataFolder` is plaintext to anything holding the OAuth token. No
  cipher is bundled: key management is the part that decides whether this is
  worth anything.
- **Conditional CloudKit writes** - `saveRecordIfUnchanged` sends the record
  change tag, so a genuine concurrent edit raises `ERR_CONFLICT` with
  `serverValue` instead of being silently clobbered. That error previously could
  not fire, which made the documented merge path unreachable.
- **More than one account** - `createGoogleDriveProvider` and
  `createCloudKitProvider` return providers that own their credentials, instead
  of reading a process-wide singleton.
- **The iCloud key-value store's other two limits are enforced.** Only the 1 MB
  per-key ceiling was checked; the 1 MB *total* and the 1024-key cap were not,
  and those are the ones that actually bite - exceeding them is silent.
- **Availability memoisation** - `isAvailable()` was called for every provider
  before every operation, which is a bridge hop for `icloudKV` and a
  `getAccessToken` call for `googleDrive`. Now cached for `availabilityTtlMs`
  (3s default).
- **`migrate()` reports what happened** - `copied` / `skipped` / `failed`, plus
  `filter`, `onProgress` and `continueOnError`. It no longer aborts on the first
  bad key, which left the user half migrated with no record of how far it got.
- **`discardPendingWrites()`**, so a "pending sync" UI can let the user give up
  on a stuck write.
- **The Jest native mock ships** as `react-native-cloud-sync/jest-mock`. The
  testing docs pointed at a file that was never in `files`.
- **The in-memory provider gained** `available`, `name`, `quota`, per-key faults
  (`only`), `setAvailable()` and `cacheClears` - enough to test the signed-out
  fleet, multi-provider tiering and account switches.

- **A read no longer destroys a newer copy it failed to fetch.** With a
  `resolve` function, read repair wrote the winner back to every provider the
  read had *asked*, including one whose `getItem` threw. If the provider that
  blipped held the newer value, a transient network error silently overwrote it.
  Only providers that actually answered are repaired now.
- **Native error detail reaches JavaScript.** React Native nests an `NSError`'s
  dictionary under `e.userInfo` rather than spreading it, so `retryAfterMs`,
  `limitBytes`, `actualBytes` and `serverValue` were all dropped on iOS. The
  outbox therefore ignored CloudKit's `retryAfter` hint, and a `ERR_CONFLICT`
  never carried the `serverValue` it is documented to carry.
- **A mirrored `removeItem` with no provider available now rejects** with
  `ERR_NOT_SIGNED_IN` instead of resolving successfully having deleted nothing.
- **`getAllKeys()` no longer truncates.** Neither the CloudKit REST client nor
  the native `CKQueryOperation` path followed the pagination handle
  (`continuationMarker` / query cursor), so both stopped at the first page.
  Since `migrate()` is built on `getAllKeys()`, a migration could quietly copy
  part of the data and report success.
- **`tiering.recordMaxBytes` is honoured.** It was documented and defaulted but
  never read, so the threshold did nothing.
- **A Google Drive file deleted from another device recovers.** File ids are
  memoised, and a stale one surfaced as `ERR_UNKNOWN` forever because nothing
  evicted it - the key became permanently unreadable and unwritable. A 404 now
  drops the memo, re-resolves the name, and reports a genuine absence as `null`.
- **The outbox drops a queued write that starts failing for a reason the user
  must act on**, after reporting it through `onError`. Re-queueing it retried
  forever, never drained and never surfaced, which is the opposite of what
  `setItem` does with the same failure.
- **CloudKit's `isAvailable()` is memoised on Android and web.** It is
  documented as safe on a render path, and the store calls it before every
  provider read - so the unmemoised probe doubled the request count of every
  `getItem`.
- **Events keep firing after a reload (iOS).** React Native briefly holds two
  module instances; the outgoing one's `dealloc` tore down the *replacement's*
  emit callback and notification observers.
- **`getConstants().hasICloudEntitlement` can be false.** It was derived from an
  identifier that falls back to `iCloud.<bundle id>`, so it was `true` for every
  app with a bundle id - including one with no iCloud capability at all.
- **The Expo config plugin merges `icloud-container-identifiers`** instead of
  overwriting it, so a container the app already declared is no longer dropped.
- **`cloudKitAssets.fetch`/`cloudKitBackup.restore` report download progress.**
  The native download used a plain completion-handler fetch with no progress
  callback at all, so a large asset (a database export, say) gave no signal
  until the whole transfer had already landed. It now reports real byte
  progress from the first callback, using a size the upload side stashes
  alongside the asset.

- **`cloudKitBackup`** - a `save`/`restore` helper built on `cloudKitAssets`
  for the common single-blob case (a database export, an archive), with
  progress scoped to just that transfer instead of the global, unfiltered
  `cloudKitAssets.onProgress` feed. See
  [the CloudKit guide](docs/providers/cloudkit.md#backuprestore-helper).
- **`googleDriveFiles`** - the Android/web equivalent of `cloudKitAssets`, for
  a file too large to hold in memory as a JS string the way `googleDrive.setItem`
  does. Uploads with Drive's resumable protocol and reads/writes in fixed
  chunks (8 MiB by default, configurable), so a 500 MB transfer never sits in
  memory whole and a chunk that drops mid-flight is retried against Drive's
  real offset instead of restarting from byte 0. Reads and writes go through a
  `GoogleDriveFileAdapter` you supply via the new `configureGoogleDriveFiles` -
  this package still has no filesystem dependency of its own. See
  [the Google Drive guide](docs/providers/google-drive.md#large-files) and
  [the cross-platform recipe](docs/recipes.md#cross-platform-large-file-backup)
  for pairing it with `cloudKitBackup`.
- **`bytesToBase64`/`base64ToBytes` are exported.** The
  `GoogleDriveFileAdapter` contract is base64 in and base64 out, while every
  modern filesystem API is byte-oriented - so the codec that bridges them now
  ships from the package entry rather than making each adapter author find one.
  Dependency-free and Hermes-safe, which `Buffer` and `atob`/`btoa` are not.
- **`WriteMode` is exported.** It is the type of `CloudStoreOptions.writeMode`,
  so callers threading the value through their own functions had to re-declare
  the union by hand.

### 🛡️ Correctness

Failure modes found and closed while building this, listed because they are the
exact paths this package exists to keep shut - and because most of them are
still live in the libraries it replaces. "Previously" here means earlier in this
repository's own history, not in any published version.

- **Google Drive picked arbitrarily between files sharing a name.** Drive names
  are not unique - it is a file store with ids - so two devices creating the
  same key while both are offline genuinely produce two files, and the list
  order Drive returns is unspecified. Taking the first match let two devices
  settle on different files and diverge permanently with nothing reported
  anywhere. Now ordered by modification time with the id as a tiebreak, so
  every device agrees; `onDuplicateName: 'error'` raises `ERR_CONFLICT`
  instead.
- **`cloudKit.onRemoteChange` accepted listeners it could never call.** The only
  `remoteChange` the native layer emits is tagged `icloudKV`, and the filter
  looked for `cloudKit` - so it was a subscription that silently never fired,
  which a caller cannot tell apart from "nothing has changed". Removed rather
  than faked: `cloudKit.onRemoteChange` is now `undefined` and checkable.
  Implementing it needs a custom zone (the default zone has no change tokens)
  or an APNs `CKDatabaseSubscription`.
- **An account change was delivered twice.** `icloudKV` and `cloudKit` both
  observe the same two system notifications and relabel them, so a store
  configured with both handed one system event to app listeners twice.
- **Key validation applied CloudKit's rules to every provider.** The record-name
  alphabet and the reserved `_` prefix are CloudKit restrictions;
  `NSUbiquitousKeyValueStore` keys are plain strings with no character rules,
  and Drive file names are nearly as permissive. Checking them unconditionally
  rejected keys that had been in production for years - a real app syncing only
  through the key-value store uses `auth/anonymousUserId/v1`, which would have
  started throwing `ERR_INVALID_KEY`. Every rule is now scoped to the provider
  that imposes it.
- **The `codec` documentation had the ordering backwards.** It said encoding ran
  after tiering picked a destination; it runs before, so a value is routed by
  the size it will actually occupy. The behaviour was right, the docs were
  wrong, and the difference matters for anyone sizing an inflating cipher
  against `kvMaxBytes`. Now pinned by tests.
- **`cloudKitEncrypted` was missing from the store's built-in provider map**,
  so naming it in `providers` raised "Unknown provider" - caught by its own
  test before release.
- **`store.getItem()` no longer resolves `null` when nothing was reachable.**
  `null` is documented as meaning "the key does not exist" and nothing else, and
  the first-launch recipe branches on it by seeding empty state - so a
  signed-out user took that branch and overwrote their real backup on the next
  write. When no configured provider is available the read now raises
  `ERR_NOT_SIGNED_IN`, matching what `setItem` and `removeItem` already did.
  `null` still means an absent key whenever at least one provider answered.
- **A queued write can no longer overwrite a newer successful one.** An offline
  `setItem(k, v1)` queued v1; a later online `setItem(k, v2)` succeeded
  directly; the next flush wrote v1 back over v2. A successful write or delete
  now invalidates anything queued for the same key and provider.
- **`flushOutbox()` no longer loses writes enqueued while it is running.** It
  snapshotted the queue, awaited the network, then wrote the snapshot back
  wholesale - discarding anything that failed and enqueued itself in between.
  It now merges, and two concurrent flushes join rather than each re-sending
  every entry.
- **`mirror` plus tiering no longer strands a stale copy.** A value that grew
  past `kvMaxBytes` was written to the larger providers and *skipped* on the
  key-value store, which kept the older, smaller copy - and reads prefer that
  provider, so `getItem` served the stale value forever. The skipped provider's
  copy is now removed, once the new value has landed somewhere. Read repair does
  the same instead of silently leaving a copy it could not overwrite.
- **An account switch no longer leaks state into the next account.** On
  `identityChanged` the store drops memoised availability, calls `clearCaches()`
  on every provider (Drive file ids, CloudKit reachability), and abandons the
  outbox - a queued entry carries no account identity, so flushing after a
  switch wrote the previous user's data into the new user's account.
- **The outbox is bounded.** It had no cap, no maximum attempts and no maximum
  age, and every enqueue rewrites the whole blob - so a long offline stretch
  degraded the write path itself. Now `outboxMaxEntries` / `outboxMaxAttempts` /
  `outboxMaxAgeMs`, with every abandoned entry reported through `onDropped`
  rather than vanishing.
- **`cloudKit.isAvailable()` no longer throws on a web build served by a
  non-Metro bundler.** webpack, Vite and Next.js do not resolve the `.web.ts`
  platform extension, and react-native-web exports no `TurboModuleRegistry`, so
  the lookup was a TypeError inside a method documented as safe on a render
  path.
- **`byteLength` no longer relies on `unescape`,** which is deprecated and
  absent in some runtimes.

### 📚 Documentation

- **The CloudKit schema is documented.** Record type `KVBlob`, a `value` String
  field, and an Asset plus `<fieldName>__size` Int per asset field. Nothing said
  what to create in the CloudKit Console, which is the difference between an app
  that works in debug and one that fails on release - Development adds fields on
  first write, Production only ever gets what you deploy.
- **`getAllKeys()` needs a queryable `recordName` index.** It runs a real query
  where the other operations address records by name, and the CloudKit guide
  previously implied no index was needed at all. `migrate()` and any
  delete-everything flow are built on it, so they fail with it.
- **The `expo-file-system` adapter example targets the modern API.** It was
  written against `getInfoAsync`/`readAsStringAsync`, which SDK 54 moved out of
  the default entry point - so it did not run on the SDK the example app pins.
  Now uses `File`/`FileHandle` with a seekable offset.
- **`outboxStorage` must be synchronous.** Three pages suggested an
  AsyncStorage-backed adapter, which cannot satisfy an interface whose
  `getString` returns a string rather than a promise. MMKV is the recommendation.
- **A store with no providers rejects writes** with `ERR_NOT_SIGNED_IN`, which
  is the wrong thing to show someone who turned sync off deliberately. The
  provider-picker recipes now branch before calling instead.
- **The example app has a Files tab** covering large-file backup and restore on
  both paths, including a working `GoogleDriveFileAdapter` - the one API that
  needs host-supplied I/O had no runnable reference.
- **CI checks documentation links and exports.** `yarn check:links` proves every
  internal link, every README link into the published site, and every public
  export still resolves; the site build now throws on a broken anchor rather
  than warning.


- **Three providers behind one API.** `icloudKV` wraps `NSUbiquitousKeyValueStore`,
  `cloudKit` wraps the CloudKit private database, and `googleDrive` wraps Drive's
  hidden `appDataFolder`. Each is usable directly, or through `createCloudStore`,
  which adds size tiering, a durable outbox, provider migration and read
  fallthrough.
- **CloudKit from Android and the web.** The same private database an iOS app
  writes to, reached over CloudKit Web Services. The REST client is shared by
  both platforms and needs no crypto, so it avoids the missing-`crypto` problem
  that stalled earlier CloudKit JS attempts in React Native.
- **A typed error contract.** Every failure rejects with a `CloudSyncError`
  carrying a stable `code`, plus `retryAfterMs`, `limitBytes`/`actualBytes` or
  `serverValue` where relevant. `null` is returned for exactly one condition -
  the key does not exist. `isRetryable()` and `requiresUserAction()` classify a
  failure so callers can decide between a silent retry and a user prompt.
- **Full account lifecycle.** All five `CKAccountStatus` values rather than a
  boolean, plus `onAccountChange` with an `identityChanged` flag so an Apple ID
  switch can invalidate user-scoped caches, and `onRemoteChange` with typed
  reasons so another device's write arrives without polling.
- **Automatic size tiering.** Values are routed to the key-value store or a
  CloudKit record field by size, so store limits stop leaking into product code.
  Binary assets are a separate explicit API - you pass a file path, not a
  string, so there is nothing for `setItem` to infer.
- **Both React Native architectures**, from 0.71. A single Swift implementation
  sits behind an `#ifdef`'d Objective-C++ bridge that selects a codegen
  TurboModule base class or an `RCTEventEmitter` bridge module.
- **A real testing story.** `createMemoryProvider` is an in-memory provider with
  fault injection, exported from the package as `/testing` and documented, so
  signed-out, offline, quota-exceeded, rate-limited and account-switch paths are
  all testable in Jest without a device.

### 🏗️ Architecture Notes

- Native events are buffered until JavaScript binds its listener. Without this,
  an `NSUbiquityIdentityDidChange` that fires during startup reaches an
  unbound codegen `std::function` and aborts the process - a crash reported
  independently three times against another library in this space.
- No Android native module ships. CloudKit and Drive are both reached over REST
  from TypeScript, which is the same code the web build runs, keeping the auth
  handling and error mapping in exactly one place.
