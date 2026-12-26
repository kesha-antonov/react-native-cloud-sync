# Error handling

Every failure is a typed rejection you can branch on. `null` means only "the key doesn't exist".

## The contract

```ts
const value = await icloudKV.getItem('k')
// null  ->  the key does not exist. Nothing else returns null.
```

Everything else rejects:

```ts
try {
  await store.setItem('k', 'v')
} catch (e) {
  e.code           // ErrorCode
  e.retryAfterMs   // on ERR_RATE_LIMITED
  e.limitBytes     // on ERR_PAYLOAD_TOO_LARGE
  e.actualBytes    // on ERR_PAYLOAD_TOO_LARGE
  e.serverErrorCode // the backend's own code, when there was one
  e.provider       // which provider raised it
  e.failures       // on a batch: [{ key, error }] for each key that failed
}
```

### Batches

When some keys of a `multiSet`, `multiRemove` or `clear()` fail, the others still go through. The error takes its code from the first failure and lists all of them in `failures`. Without `failures`, the whole batch failed for one reason, for example no network.

A `multiGet` rejects the same way when some keys can't be read, because a `null` in their place would say that they don't exist. Ask again without the keys in `failures` to get the others:

```ts
async function readWhatCanBe(keys: string[]) {
  try {
    return await store.multiGet(keys)
  } catch (e) {
    const failed = new Set(isCloudSyncError(e) ? e.failures?.map(f => f.key) : [])
    const rest = keys.filter(key => !failed.has(key))
    if (failed.size === 0 || rest.length === 0) throw e
    return await store.multiGet(rest)
  }
}
```

[`useCloudItems`](hooks.md#useclouditems) does this for you.

## Codes

Codes map CloudKit's errors ([framework][ck], [Web Services][ckerrors]) and Drive's HTTP statuses; the original is kept on `serverErrorCode`. Per-provider details: [CloudKit](providers/cloudkit.md#errors-specific-to-cloudkit), [Google Drive](providers/google-drive.md#errors-specific-to-drive).

| Code | Meaning | Typical response |
|---|---|---|
| `ERR_NOT_SIGNED_IN` | No account signed in | Prompt sign-in |
| `ERR_ACCOUNT_RESTRICTED` | Parental controls or MDM | Explain; do not retry |
| `ERR_ACCOUNT_UNAVAILABLE` | `temporarilyUnavailable` | Retry silently later |
| `ERR_ACCOUNT_UNDETERMINED` | Status not yet known, or the credential was replaced while the call ran and nobody can say whether it is still the same user | Do nothing yet, or try again |
| `ERR_AUTH_EXPIRED` | Credential expired | Re-auth |
| `ERR_NETWORK_UNAVAILABLE` | Offline or unreachable | Queue and retry |
| `ERR_QUOTA_EXCEEDED` | Storage full | Tell the user |
| `ERR_RATE_LIMITED` | Backing off - including Drive's transient 5xx | Retry after `retryAfterMs` |
| `ERR_PAYLOAD_TOO_LARGE` | Above the store's limit | Use a bigger provider |
| `ERR_INVALID_KEY` | Key cannot round-trip through the configured providers, an invalid CloudKit identifier (name, zone, record type, field), a record of another type under the requested name, a key or value that is not a string, a file path that is not absolute, or a folder in iCloud Drive where a document is expected | Fix the key, or `sanitizeKey` it |
| `ERR_TIMEOUT` | Ran longer than the configured timeout | Retry; it may still be in flight |
| `ERR_CONFLICT` | Google Drive holds several files for one key and `onDuplicateName` is `'error'`; or a file kept changing while it was downloaded | Remove the extra files, or use the default `'newest'`; try the download again |
| `ERR_CONTAINER_MISCONFIGURED` | Entitlement, container, token or CloudKit permission (`ACCESS_DENIED`) problem | Fix the build or the Console |
| `ERR_UNSUPPORTED_PLATFORM` | Provider unavailable here | Branch on `isAvailable()` |
| `ERR_CANCELLED` | Cancelled by the caller, or [another user signed in](store.md#account-switches) before the call was done | Nothing: they asked for it, or it was about somebody who has left |
| `ERR_UNKNOWN` | Unclassified; `cause` holds the original. `serverErrorCode: 'UNTRUSTED_URL'` means a URL was refused: a Drive URL outside googleapis.com, or a non-HTTPS CloudKit asset URL | Report it |

Notes:

- `ERR_INVALID_KEY` fires **before** the request, instead of a confusing `BAD_REQUEST` (see [keys](store.md#keys)).
- `ERR_TIMEOUT` is an abandoned wait, not a failure.
- `ERR_CANCELLED` comes from [`cloudKitAssets.cancel`](providers/cloudkit.md#assets), `cloudKitBackup.cancel`, or an `AbortLike` signal passed to [`googleDriveFiles`](providers/google-drive.md#large-files). A call to the store or a provider rejects with it when another user has signed in since it was made: what it read or was about to write is the previous user's

## Classifying without a switch

```ts
import { isCancelled, isRetryable, requiresUserAction } from 'react-native-cloud-sync'

try {
  await store.setItem('k', 'v')
} catch (e) {
  if (isCancelled(e)) return                          // they asked, or they are gone; say nothing
  if (requiresUserAction(e)) promptUser(e.code)       // signed out, out of storage
  else if (isRetryable(e)) scheduleRetry(e.retryAfterMs)
  else report(e)
}
```

Check `isCancelled` first: a cancellation isn't a fault. The [facade](store.md)'s outbox already queues retryable failures, so most call sites need only `requiresUserAction`.

## Recognising an error

```ts
import { isCloudSyncError } from 'react-native-cloud-sync'

if (isCloudSyncError(e)) console.warn(e.code)
```

Use the guard, not `instanceof`: bridge rejections can arrive as plain objects, so it checks shape.

## Distinguishing "absent" from "broken"

```ts
let value: string | null = null
try {
  value = await store.getItem('playlist')
} catch (e) {
  // Reached the cloud and something went wrong. Do NOT treat this as
  // "no backup exists" - that is how apps overwrite good remote data
  // with an empty local state.
  return showSyncError(e)
}

// Genuinely nothing stored yet, so seeding is safe.
if (value == null)
  seedInitialState()
```

This works because the facade raises `ERR_NOT_SIGNED_IN`, never `null`, when no provider is reachable:

```ts
// One provider down, another up and holding the value -> the value.
// Every provider down -> ERR_NOT_SIGNED_IN, never null.
```

[ck]: https://developer.apple.com/documentation/cloudkit
[ckerrors]: https://developer.apple.com/library/archive/documentation/DataManagement/Conceptual/CloudKitWebServicesReference/ErrorCodes.html
