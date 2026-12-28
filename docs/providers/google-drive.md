# Google Drive

Drive's hidden [`appDataFolder`][appdata]: a per-app, per-Google-account folder that never appears in the user's visible Drive.

## When to use it

An always-on backend for a cross-platform app. It behaves the same on iOS, Android and web, and unlike CloudKit's Android path it needs no periodic re-auth.

| | |
|---|---|
| Platforms | iOS, Android, web |
| Auth | OAuth, [`drive.appdata` scope][drivescopes], supplied by your app |
| Size limits | the user's Drive quota |
| Survives app uninstall | yes; tied to the account, gone only on Drive disconnect or direct deletion |
| Remote change events | polled (see [below](#knowing-when-another-device-wrote)) |
| Visible to the user in Drive | no |

## Setup

You own the consent flow and supply a token getter. It works with any sign-in library, and in a browser.

```ts
import { configureGoogleDrive } from 'react-native-cloud-sync'

configureGoogleDrive({
  getAccessToken: async () => (await GoogleSignin.getTokens()).accessToken,
  onAuthExpired: () => reconnectDrive(),
})
```

`getAccessToken` runs before every request. Refresh silently there instead of caching a token that may expire. It is never called again while a call is still running, so a sign-in library that takes one question at a time (`getTokens()` on Android does) is fine as it is.

- Return `null`, or reject, when nobody is connected
- The token decides whose data a call is about. Look up who is signed in before you wait for anything else: the token of somebody who signs in meanwhile would count as the caller's
- Offline, an expired token can't be renewed, but the user is still there. Pass on what the library rejects with. A failure of the network is told apart, also as `ERR_NETWORK_UNAVAILABLE`, and writes are queued instead of refused

`onAuthExpired` is called once for each token Drive refuses, however many requests come back refused with it, and not again on a timer. If the user dismisses your prompt, offer the sign-in from your own UI: `getAccountStatus()` and the `ERR_AUTH_EXPIRED` and `ERR_NOT_SIGNED_IN` your calls reject with say when. The refused request waits for the prompt for up to `timeoutMs` (60 seconds by default) and rejects either way.

Writes waiting in [the outbox](../store.md#the-outbox) are kept and sent with the next token. See [availability](#availability) for what a refused token means until then.

The one-time connect with `@react-native-google-signin/google-signin`:

```ts
GoogleSignin.configure({
  scopes: ['https://www.googleapis.com/auth/drive.appdata'],
  webClientId: WEB_CLIENT_ID,
  iosClientId: IOS_CLIENT_ID,
})

await GoogleSignin.hasPlayServices()
await GoogleSignin.signIn()          // account picker + consent, once
```

After that, `signInSilently()` keeps reads and writes silent.

## Operations

```ts
import { googleDrive } from 'react-native-cloud-sync'

await googleDrive.setItem('playlist.json', JSON.stringify(tracks))

const raw = await googleDrive.getItem('playlist.json')
// null means no such file.

await googleDrive.removeItem('playlist.json')

const names = await googleDrive.getAllKeys()   // paginated internally
```

Keys are file names inside `appDataFolder`.

## Large files

`setItem` holds the whole value in memory as a string: fine for JSON, not for a 500 MB database. `googleDriveFiles` (the Android/web counterpart of `cloudKitAssets`) uses Drive's resumable upload:

- fixed chunks, 8 MiB by default, at most one in memory
- after a dropped connection, a timeout or a busy server the upload goes on from where Drive has it. It pauses a little longer each time, and ends with the error when five tries in a row bring nothing more
- a download goes on in the same way, in smaller pieces where a whole chunk does not arrive in time

The package has no filesystem dependency, so you supply an adapter that wraps your fs library. For one that works with bytes, such as `expo-file-system`, that is a `GoogleDriveByteAdapter`:

```ts
import { configureGoogleDriveFiles } from 'react-native-cloud-sync'
import { File } from 'expo-file-system'

configureGoogleDriveFiles({
  statSize: async (uri) => {
    const file = new File(uri)
    if (!file.exists) throw new Error(`There is no file at ${uri}`)
    return file.size
  },

  readBytes: async (uri, position, length) => {
    const handle = new File(uri).open()
    try {
      handle.offset = position
      return await handle.readBytes(length)
    }
    finally {
      handle.close()
    }
  },

  writeBytes: async (uri, bytes) => {
    const file = new File(uri)
    file.create({ intermediates: true, overwrite: true })
    const handle = file.open()
    try {
      await handle.writeBytes(bytes)
    }
    finally {
      handle.close()
    }
  },

  appendBytes: async (uri, bytes) => {
    const handle = new File(uri).open()
    try {
      handle.offset = handle.size ?? 0
      await handle.writeBytes(bytes)
    }
    finally {
      handle.close()
    }
  },
})
```

Notes on this adapter:

- `statSize` has to throw when the file is not there. `size` is 0 then, and on Android `open()` creates the file, so a `save` with a wrong path would replace the backup in Drive with an empty one
- It uses the `expo-file-system` `File`/`FileHandle` API (SDK 54), which also works in a bare RN project. `FileHandle` reads and writes at any offset, so a chunk costs only its own bytes.
- Close the handle in `finally`; an open handle blocks the file from being moved or deleted.
- Keep the `await`s: newer `expo-file-system` versions read and write asynchronously, and without them the handle closes first.
- `readBytes` may give fewer bytes than it was asked for. The rest is read in another call, and a file that ends too early is not saved

For a library that takes and gives base64, supply a `GoogleDriveFileAdapter` with [`readChunk`, `writeChunk` and `appendChunk`](../API.md#configuration) instead of the last three. `react-native-fs` is one, but has had no commits in two years and 600+ open issues. Prefer bytes where you can: base64 is converted in JavaScript, which can hold up the UI of a slow phone with every chunk.

A working version (adapter, upload, download, progress) is in the **Files** tab of the [example app](https://github.com/kesha-antonov/react-native-cloud-sync/blob/main/example).

Then:

```ts
import { googleDriveFiles } from 'react-native-cloud-sync'

await googleDriveFiles.save({
  name: 'backup.db',
  fileUri: dbPath,
  onProgress: ({ fraction }) => setUploadProgress(fraction),
})

const restoredPath = await googleDriveFiles.fetch({
  name: 'backup.db',
  destinationUri: `${documentsDir}/restored.db`,
  onProgress: ({ fraction }) => setDownloadProgress(fraction),
})
// null when nothing has been saved under that name. destinationUri is not
// touched then, unless another device deletes the file during the download
```

The files are in the same folder as the keys of `googleDrive`. So `getAllKeys()` lists them and `clear()` of a store with `googleDrive` removes them. Give them a prefix, and keep to it when you list keys. `getItem`, `multiGet` and `getAllItems()` reject for a file above 64 MiB (`maxValueBytes` in `configureGoogleDrive`) with `ERR_PAYLOAD_TOO_LARGE` before they download it, as the value would have to fit into memory.

Calling `save`/`fetch` before `configureGoogleDriveFiles` rejects with `ERR_CONTAINER_MISCONFIGURED`, naming the missing call. It is separate from `configureGoogleDrive` because most apps never move files this large.

### Resuming after the app is killed

A dropped connection resumes automatically. To also resume after the process dies, pass `sessionStore` to `configureGoogleDrive`:

```ts
import { configureGoogleDrive } from 'react-native-cloud-sync'

configureGoogleDrive({
  getAccessToken: () => secureStore.get('driveAccessToken'),
  sessionStore: {
    get: name => AsyncStorage.getItem(`drive-session:${name}`).then(v => v ? JSON.parse(v) : null),
    set: (name, session) => AsyncStorage.setItem(`drive-session:${name}`, JSON.stringify(session)),
    remove: name => AsyncStorage.removeItem(`drive-session:${name}`),
  },
})
```

How it behaves:

- Without it, a killed process restarts `save` from byte 0. With it, `save` persists the session first, and the next `save` for the same `name` (even in a new process) asks Drive for the real offset and resumes.
- A session is reused only if the source file is still the same: its size matches, and so does a checksum of the part already sent. It also has to belong to the Google account signed in now. A changed file, another account, or a session Drive no longer recognizes (they last about a week), starts fresh.
- A session is a small JSON record; any key-value storage you already have will do.
- Cancelling via `signal` drops the session, since a deliberate stop is not a crash. So does writing or removing the same name.
- A `sessionStore` that fails is logged and does not fail the upload. It only starts over after a restart
- A stored `sessionUrl` must be on `https://www.googleapis.com/` or `https://<host>.googleapis.com/upload/`. Anything else (for example a tampered entry) is ignored and a fresh session starts, so the access token is never sent elsewhere.

If your concern is losing transfers to backgrounding or an OS kill, consider [`@kesha-antonov/react-native-background-downloader`][rnbd]. Its `createUploadTask`/`createDownloadTask` hand the transfer to `NSURLSession` or a foreground service, and `getExistingUploadTasks`/`getExistingDownloadTasks` re-attach to it. It does whole-file HTTP, not byte ranges, so it cannot be the file adapter; you would call Drive's non-resumable `uploadType=media`/`alt=media` endpoints directly.

CloudKit equivalents on iOS/macOS: [assets](cloudkit.md#assets), [backup/restore](cloudkit.md#backuprestore-helper). [Recipes](../recipes.md#cross-platform-large-file-backup) wraps both behind one function.

[rnbd]: https://www.npmjs.com/package/@kesha-antonov/react-native-background-downloader

## Availability

```ts
// False when not configured, or when no token is available.
if (!(await googleDrive.isAvailable()))
  promptConnect()
```

`isAvailable()` only asks your `getAccessToken`. It makes no request of its own, so it is safe on a render path. Offline with an expired token it is `true`, because somebody is signed in, unless `getAccountId` says otherwise.

A token Drive has answered HTTP 401 for counts as no token: `isAvailable()` is `false` and `getAccountStatus()` is `'noAccount'` until `getAccessToken` returns another one, so a [store](../store.md) sends nothing with it and its calls reject with `ERR_NOT_SIGNED_IN`. The same token is tried again after 5 minutes, in case Drive refused it by mistake.

## Who is signed in

The [store](../store.md#account-switches) keeps each Google account's data apart. A call that is still running when another account signs in rejects with `ERR_CANCELLED`, and a queued write is dropped when another account is signed in by the time it is sent. `googleDrive.getAccountId()` asks Drive, once per access token, so it needs the network.

If your sign-in library already knows the user, pass that and the id is there offline too:

```ts
configureGoogleDrive({
  getAccessToken: async () => (await GoogleSignin.getTokens()).accessToken,
  getAccountId: () => GoogleSignin.getCurrentUser()?.user.id ?? null,
})
```

Return `null` when nobody is signed in, and an opaque id rather than an email address: the store [keeps it on the device](../store.md#making-it-durable). Add it before the first release that queues writes: the id you return differs from the one Drive gives, so writes queued under the other one are dropped once.

A new account is noticed when the next request asks for a token. There is nothing to reconfigure, and cached file ids go by themselves. Without `getAccountId`, a call made right after the switch while the library is still busy with a token for the previous account can reject with `ERR_CANCELLED`. Make it again.

## What happens on a reinstall

The files survive; they belong to the Google account. The session does not: after a reinstall the user taps to connect once, and `getItem` reads the previous data.

## Performance notes

The [Drive `files` API][drivefiles] has no get-by-name endpoint, so a read resolves the name to a file id first. This package does that with one scoped `q=` query and caches the id, so a read is usually one request. (Listing every file and filtering client-side is what makes some implementations take minutes on large accounts.)

- A cached id is used for up to 5 minutes, then the name is looked up again. Another device may have made a second file with that name, and only a listing shows it
- Lookups for calls made in the same turn go out together: a screen full of `getItem` calls takes one listing per 50 keys, and then one request per value. With 6 listings on their way, the next lookups wait for one of them and go out together as well
- `getItemWithMeta` (used by [`resolveByModifiedAt`](../store.md#resolve)) always re-lists the name, since a cached `modifiedTime` goes stale as soon as another device writes. That is one request more than `getItem`.
- Drive has no batch endpoint for file content, so a batch still costs one request per key. They run a few at a time (6 reads, 3 writes), and the lookups before them are shared: one listing per 50 keys instead of one per key.
- Single calls made at once share those 3 writes too. Drive throttles an account that sends more than about 3 a second for long, so more at a time only makes for more of them refused. A request that hangs makes room for the next one after 5 seconds
- Writes to one key or file run one after another, in the order you ask for them, so the last one stays. Drive allows several files with the same name, so two first writes at once would each create one
- `removeItem` lists the name afresh and deletes every file under it, so an older duplicate cannot come back.
- `googleDriveFiles.fetch` checks that the file did not change while it was downloading in chunks, and starts over if it did. After three tries it rejects with `ERR_CONFLICT` and `serverErrorCode: 'CHANGED_DURING_DOWNLOAD'`.

## Errors specific to Drive

| Code | Cause |
|---|---|
| `ERR_NOT_SIGNED_IN` | `getAccessToken` returned null or rejected, or gives a token Drive has refused already |
| `ERR_NETWORK_UNAVAILABLE` | Drive can't be reached, or `getAccessToken` rejected because the network is missing |
| `ERR_AUTH_EXPIRED` | HTTP 401, or a 403 with `reason: insufficientPermissions` (the token lacks the scope) or with none; `onAuthExpired` fires, once per token |
| `ERR_RATE_LIMITED` | HTTP 429, or a 403 with `reason: userRateLimitExceeded`/`rateLimitExceeded`/`dailyLimitExceeded`; `retryAfterMs` set from `Retry-After` when present, at most 1 hour |
| `ERR_RATE_LIMITED` | HTTP 408/500/502/503/504, which Google documents as transient; `serverErrorCode` is `HTTP_503` and so on, and `retryAfterMs` comes from `Retry-After` when sent |
| `ERR_QUOTA_EXCEEDED` | A 403 with `reason: storageQuotaExceeded`: the user's Drive is full (Drive does not use 507) |
| `ERR_ACCOUNT_RESTRICTED` | A 403 with `reason: domainPolicy`: the administrator of a Workspace account doesn't allow the app |
| `ERR_CONTAINER_MISCONFIGURED` | A 403 with `reason: accessNotConfigured`: the Drive API is not enabled in your Google Cloud project |
| `ERR_PAYLOAD_TOO_LARGE` | The value is above `maxValueBytes` |
| `ERR_CANCELLED` | Another Google account signed in while the call was running, or its `signal` was aborted |
| `ERR_ACCOUNT_UNDETERMINED` | The token was replaced while the call was running, and Drive could not say whether it is the same user's |
| `ERR_UNKNOWN` | Any other 403, about this one file or request. The reason is in `serverErrorCode` |
| `ERR_UNKNOWN` | `serverErrorCode: 'UPLOAD_STALLED'`: Drive took no more of a file, without saying why. The next `save` starts it over |
| `ERR_UNKNOWN` | `serverErrorCode: 'UNTRUSTED_URL'`: a request or resumable session URI outside `https://www.googleapis.com` (or `https://<host>.googleapis.com/upload/`); refused before the token is attached |

See [Error handling](../errors.md).

[appdata]: https://developers.google.com/workspace/drive/api/guides/appdata
[drivescopes]: https://developers.google.com/workspace/drive/api/guides/api-specific-auth
[drivefiles]: https://developers.google.com/workspace/drive/api/reference/rest/v3/files

## Knowing when another device wrote

Drive's webhooks need a public HTTPS endpoint, so a mobile client cannot subscribe. `onRemoteChange` polls Drive's change cursor instead:

```ts
const off = googleDrive.onRemoteChange?.(({ keys }) => reload(keys))
```

- Polling runs only while there are subscribers. The default interval is 30s (`changePollIntervalMs` on `createGoogleDriveProvider`); an empty poll is one request.
- Deletions are reported too. Every name in the feed (removed, changed, or a same-named copy from another device) drops its cached file id, so the next read re-lists it.
- The starting cursor is taken when the first listener subscribes, so no write in between is missed. The first poll reports nothing, so a new subscriber is not flooded with history.
- After an account switch, polling goes on for the new account from a fresh cursor
- Nothing is polled while there is no token, or only one Drive has refused. It picks up where it stopped once there is another

## Storage usage

```ts
const [drive] = await store.getQuota()
// { provider: 'googleDrive', usedBytes: 4_100_000_000, totalBytes: 15_000_000_000 }
```

This is the whole Google account's usage, not the `appDataFolder` share (Drive has no per-folder figure). The account limit is what a write hits anyway.

`totalBytes` is absent, not zero, for pooled or unlimited Workspace accounts. Do not show an "out of space" prompt that treats it as zero.

## Cancelling a transfer

```ts
const controller = new AbortController()

await googleDriveFiles.save({
  name: 'backup.sqlite',
  fileUri: localPath,
  signal: controller.signal,
})
```

It takes effect at once, also in the middle of a chunk. During the last one of an upload it can come too late: Drive has the file then. A later `save` of the same name starts a fresh session.

`signal` is typed structurally: a polyfilled `AbortController` works and you do not need `lib.dom` in your tsconfig.
