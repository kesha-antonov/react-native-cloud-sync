# Security

What the library sends, what it leaves on the device, and what your app has to look after. Which data is end-to-end encrypted is on its own page: [Encryption](encryption.md).

## Where data and tokens go

| | Hosts |
|---|---|
| iCloud on Apple platforms | None of its own. The system's iCloud frameworks do the talking |
| CloudKit on Android and the web | `https://api.apple-cloudkit.com`, and for files the HTTPS address CloudKit answers with |
| Google Drive | `https://www.googleapis.com`, and for uploads `https://<host>.googleapis.com/upload/` |

That is all of them: no server in between, no analytics. The package has no runtime dependencies.

The user's token goes to Apple's API or to Google's, and nowhere else. An address from outside, for example a stored upload session that was tampered with, is refused before the token is attached (`serverErrorCode: 'UNTRUSTED_URL'`).

Tokens are kept in memory only. Saving them is up to your app.

## What stays on the device

| What | Where | Contains |
|---|---|---|
| Writes that wait to be sent | Your [`outboxStorage`](store.md#making-it-durable). In memory without one | Keys and values in the clear, or the values as your `codec` encoded them. Never those of `cloudKitEncrypted` |
| Whose they are | The same storage. On Apple platforms also `Library/Application Support/RNCloudSync` | Account ids: a hash for iCloud, what your `getAccountId` returns, or else the opaque id the service gives. Also which of them were signed in at the same time, up to 20 combinations, and that more than one person has used the app, if so |
| Names of the CloudKit records | `Library/Caches/RNCloudSync` on Apple platforms, in a zone with [200 changes or more](providers/cloudkit.md#how-the-keys-are-listed) | Keys, no values |
| Interrupted Drive uploads | Your [`sessionStore`](providers/google-drive.md#resuming-after-the-app-is-killed), if you pass one | The address of one upload. Whoever has it can go on with that upload for about a week |
| Downloaded files | Your `destinationUri`. The temporary directory without one | The file |

## Several users on one device

What one user has queued, cached or asked for never reaches another one: every call and every queued write belongs to the account it was made for, and is dropped or rejected when a different one is signed in. See [account switches](store.md#account-switches). A provider of your own can only be covered as far as it says who is signed in: give it [`getAccountId`](API.md#the-provider-contract).

What your screens show is yours to clear, in `store.onAccountChange`. The [hooks](hooks.md) do it by themselves.

## What your app has to do

- Save tokens in the Keychain or the Keystore, for example with `expo-secure-store`, not in AsyncStorage
- Encrypt the queue if its values are sensitive: an MMKV storage with an `encryptionKey`, or a [`codec`](store.md#encrypting-at-rest)
- Put nothing private into keys. No provider encrypts them, and neither does `codec`
- Return an opaque id from `getAccountId`, not an email address
- Check what you read before you use it. Another device, an older version of the app, or anybody with access to the account may have written it. A value that came back is not proof of who the user is, or of what they have paid for
- Ask Google for the `drive.appdata` scope only. It can't reach the user's own files
- Ship CloudKit's Client API token if you need the REST path: it grants nothing the signed-in user can't do anyway. Never ship a server-to-server key

## What is logged

A function or a storage of your app that throws is logged with its own error. `setLogsEnabled(true)` adds native lines about iCloud events, with the reason and the number of keys. The library itself never logs a key, a value or a token.

## The package

Releases are built and published by GitHub Actions with [provenance][provenance], so npm can tie each one to the commit it was made from. `npm audit signatures` checks that in your project.

[provenance]: https://docs.npmjs.com/generating-provenance-statements
