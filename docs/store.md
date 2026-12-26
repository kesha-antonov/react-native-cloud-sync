# The store facade

One API over several providers, with size tiering, a durable outbox, read fallthrough and migration. Use it when the app shouldn't care which cloud holds a value; use the providers directly when it should.

```ts
import { createCloudStore } from 'react-native-cloud-sync'

const store = createCloudStore({
  providers: ['icloudKV', 'googleDrive'],  // preference order
  tiering: 'auto',
  outbox: true,
  outboxStorage: mmkvAdapter,
  onError: e => report(e),
})
```

| Method | Behaviour |
|---|---|
| `getItem(key)` | Falls through the provider list until a value is found. Counts writes that still wait in the outbox |
| `setItem(key, value)` | Writes to the first available provider, routed by size |
| `removeItem(key)` | Removes from every available provider |
| `getAllKeys()` | Union across every available provider |
| `migrate({ from, to })` | Copies every key. The source is left intact |
| `flushOutbox()` | Retries queued writes that are due |
| `pendingWrites()` | Queued entries, for a "pending sync" indicator |
| `registerProvider(p)` | Adds a provider - e.g. the in-memory test double |

## How the provider list is used

`providers: ['icloudKV', 'googleDrive']` does not mean "write to both" by default.

| | Default (`failover`) | `writeMode: 'mirror'` |
|---|---|---|
| `setItem` | first available provider **only** | **every** available provider |
| `removeItem` | every available provider | every available provider |
| `getItem` | falls through the list | falls through the list |
| `getAllKeys` | union across all | union across all |

### `failover` - the providers are alternatives

```ts
createCloudStore({ providers: ['icloudKV', 'googleDrive'] })
```

On an iPhone signed in to iCloud, writes go to **iCloud only**. Drive is a read fallback, not a second destination.

So there is no cross-platform sync: Android can't reach iCloud and Drive was never written. Use `mirror` for that, or put the user on Drive.

Deletes still go to every provider, because a write may have landed on a later one (the preferred one was down, or tiering routed past it). The preferred provider is the last one, so that reads don't come to an older copy behind it meanwhile. `removeItem` rejects if no provider has removed the key, and also if one refuses to and goes on showing it. A provider that can't be reached gets the removal later, from the [outbox](#the-outbox).

### `mirror` - the same data in more than one place

```ts
createCloudStore({
  providers: ['icloudKV', 'googleDrive'],
  writeMode: 'mirror',
})
```

Every write goes to every available provider, so the iPhone writes to iCloud and Drive, and Android finds the data on Drive.

- Costs one request per provider per write; the user must be connected to each. One that is signed out at the time [misses the write](#read-fallthrough)
- Partial failure counts as success: a destination that failed for a retryable reason queues in the [outbox](#the-outbox). The write rejects when no provider has it or is still to get it
- It also rejects when reads would not return it: a provider earlier in your list than any that has the value did not take it, may still have an older one, and is not tried again. That is so after a refusal such as `ERR_CONFLICT`, and after any failure with `outbox: false`. With [`resolve`](#resolve) it resolves, as reads see both values. A provider later in the list that failed is only reported through `onError`
- A provider that refuses a value for good, because its storage is full for example, has its older copy of the key removed once another provider has the value. Reads would return the old copy otherwise. With [`resolve`](#resolve) it stays, as the resolver sees which one is newer
- Deletes go everywhere too.
- A provider too small for the value is skipped: a 200 KB value goes to Drive only. Fitting nowhere rejects with `ERR_PAYLOAD_TOO_LARGE`.

### Read fallthrough

In both modes `getItem` returns the first value found among available providers, in order. `getAllKeys()` unions across providers; one that can't list doesn't hide the others.

A write that still waits in the [outbox](#the-outbox) counts as done, in reads, listings, hooks and `migrate()`: the value a provider is still to get is read instead of the copy it has, and a key that is to be removed there is gone. So what was saved offline is read back, and a change made on top of it keeps it.

A provider that fails is passed over when another one has the key. `null` means that every provider asked knows the key isn't there: when one of them could not tell and no other had the key, the read rejects instead. `onError` hears of a failure that another provider's answer hides, except for one that passes by itself (offline, throttled).

First found is not newest, not even on a single device. A provider that is signed out during a save, or whose token has expired, misses the value, and the next one takes it. Once the user is back, the first provider still has its older copy, and reads return that one. With [`resolve`](#resolve) they return the newer one and bring the first provider up to date.

## Two-way sync across a mixed fleet

Mirroring puts a copy in every store, but reads go wrong once both sides write. An iPhone with `['icloudKV', 'googleDrive']` and `mirror`, and an Android phone that only reaches Drive:

1. The iPhone writes. iCloud and Drive both hold `A`.
2. The Android phone writes. Drive now holds `B`; iCloud still holds `A`, because Android cannot reach it.
3. The iPhone reads. iCloud is first and has a value, so it returns `A` and never looks at Drive.

The iPhone serves stale data indefinitely.

### `resolve`

The store holds opaque strings, so only your app knows which copy is newer. With a resolver, a read consults **every** available provider and lets you pick the winner:

```ts
import { createCloudStore, resolveByTimestamp } from 'react-native-cloud-sync'

const store = createCloudStore({
  providers: ['icloudKV', 'googleDrive'],
  writeMode: 'mirror',
  resolve: resolveByTimestamp('updatedAt'),
})
```

`resolveByTimestamp`: JSON values with a timestamp field (epoch millis or ISO string), newest wins. A datable value beats an undatable one; ties keep the earlier provider, so results don't flap.

`resolveByUnion`: merges JSON arrays, so elements added on different devices (favorite ids, dismissed tips) all survive.

```ts
import { resolveByUnion } from 'react-native-cloud-sync'

resolve: resolveByUnion({ key: item => item.id })
```

Deletions don't propagate through a union. If that matters, track removals yourself (a `removedIds` set synced the same way). An element that `key` has no string or number for is compared as a whole.

Or write your own:

```ts
resolve: (candidates) => {
  // candidates: [{ provider, value }, ...] in preference order
  return merge(candidates.map(c => JSON.parse(c.value)))
}
```

Returning `null` reads as absent. Anything else that is not a string is an error of that read, as is a resolver that throws. All built-in resolvers are listed in the [API reference](API.md#resolvers).

### Read repair

After resolving, the winner is written back to every provider that disagreed, so later reads don't have to resolve again. A provider the winner is too large for loses its copy, once another one has the winner. Repair is best-effort and never fails the read. Disable with `repairOnRead: false`.

A write queued in this device's [outbox](#the-outbox) is one more candidate. It comes right before the copy it is to replace, so a provider can be in the list twice, and its `modifiedAt` is the time it was queued. A queued write that loses is dropped (or the next flush would undo the repair); one that wins is left to the outbox; a queued delete is never undone.

A provider that has no room left is not repaired for five minutes, or until it takes a write. Where every key takes a request of its own, as on Drive, three keys are repaired at a time.

With a resolver that goes by `modifiedAt`, copies are written only when every provider with timestamps has answered. The server dates a copy anew, so a copy of an older value would beat a newer one that a provider couldn't give at that moment. On a device where one of them is never signed in, reads still resolve but nothing is repaired. A value that another device saves between the read and the copy loses against the copy. A timestamp inside the value (`resolveByTimestamp`) has neither problem.

With `resolve` set, `multiGet`, `getAllItems()` and [`useCloudItems`](hooks.md#useclouditems) resolve and repair each key as `getItem` does.

### The cost

A resolving read costs one request per provider instead of one, plus possible repair writes. Cache hot keys or keep them on a single provider.

A resolver that reads `modifiedAt` also needs server timestamps. They are free on CloudKit. Drive needs a listing for them before every download (one per 50 keys in a `multiGet`), and a provider without `multiGetWithMeta` one `getItemWithMeta` per key. A custom resolver that ignores `modifiedAt` should set `usesModifiedAt = false` to do without:

```ts
const byVersion: ResolveFn = candidates => pickHighestVersion(candidates)
byVersion.usesModifiedAt = false
```

Without a resolver, reads stop at the first non-null value.

## Tiering

Routes each write by size, so store limits stay out of product code.

| Payload | Backing store |
|---|---|
| up to 64 KB (`kvMaxBytes`) | iCloud key-value store |
| up to 900 KB (`recordMaxBytes`) | a CloudKit record field |
| larger | Google Drive (no cap) |

`recordMaxBytes` covers `cloudKitEncrypted` too. A value above a cap goes to the next provider in your list that is large enough and available. With only `['icloudKV', 'cloudKit']`, a 2 MB value fits nowhere and rejects.

When a value outgrows a provider, its old copy there is removed as soon as the value is stored elsewhere. Until then, offline for example, reads skip that copy and return the value from the outbox. If the provider refuses to remove it, the write rejects, because reads would go on returning it.

```ts
import { DEFAULT_TIERING } from 'react-native-cloud-sync'

createCloudStore({
  providers: ['icloudKV', 'cloudKit'],
  tiering: { kvMaxBytes: 32 * 1024, recordMaxBytes: 900 * 1024 },
})
```

`tiering: 'off'` always writes to the preferred provider.

If no large-enough provider is available, the write rejects with `ERR_PAYLOAD_TOO_LARGE` before reaching the OS.

Binary assets are **not** tiered; they take a file path. See [CloudKit assets](providers/cloudkit.md#assets).

## The outbox

A write that fails for a **retryable** reason (offline, rate limited, account temporarily unavailable) is queued and retried with exponential backoff, honouring `retryAfterMs`. With `outbox: false` it rejects instead, and nobody tries again. What an earlier version of your app has queued is still sent by `flushOutbox()`.

A write that fails for a reason **the user must act on** (signed out, quota exceeded) is not queued; it rejects immediately. With [`mirror`](#mirror---the-same-data-in-more-than-one-place) that is so only if no other provider has taken the value or has it queued.

A queued write that is turned away later because of the account (`ERR_NOT_SIGNED_IN`, `ERR_AUTH_EXPIRED`, `ERR_ACCOUNT_RESTRICTED`: signed out, a token or session that has expired) stays queued. It uses up no attempts and is sent once the account is back, or dropped as `accountChanged` if [another one](#account-switches) signs in. The failure is reported through `onError` each time.

A queued write that fails for any other reason the user must act on (quota exceeded, a value the provider will never take) is reported through `onError` and dropped. Two things are taken care of then:

- When another provider has the value, the older copy at the one that refused it is removed, as after a [direct write](#mirror---the-same-data-in-more-than-one-place). When another provider is still to get it, the write waits for that and is tried again every five minutes
- When the write had taken the place of a removal that was still queued, the removal stays in the queue. A removed key doesn't come back because the value saved after it was lost

```ts
// On reconnect, or on app foreground:
const { drained, remaining, dropped } = await store.flushOutbox()
```

### Draining it automatically

`autoFlush` calls `flushOutbox()` shortly after the store is created, on foreground and on a timer:

```ts
createCloudStore({
  providers: ['icloudKV', 'googleDrive'],
  autoFlush: true,                       // foreground + a 60s timer
  // or: autoFlush: { onForeground: true, intervalMs: 30_000 }
})
```

The timer only runs while the app is active. It is not network-aware, to avoid a `@react-native-community/netinfo` dependency; call `flushOutbox()` from your own NetInfo listener if you want reconnect flushes.

### Giving up

The queue is bounded, since every enqueue rewrites the whole blob:

| Option | Default | Meaning |
|---|---|---|
| `outboxMaxEntries` | 1000 | Oldest is evicted when full |
| `outboxMaxAgeMs` | 7 days | An older value is not sent any more, over whatever was saved since |
| `outboxMaxAttempts` | no limit | Failed attempts per write. Being offline does not count. A server that is down, a rate limit and a connection too slow for an answer do, so a low number loses what is queued when one of them lasts |

After the n-th failure the next retry waits 2^n seconds, capped at five minutes (or the server's `Retry-After`, clamped to 0 to 1 hour). That is a minimum: retries only run when a flush does.

Every abandoned entry is reported:

```ts
createCloudStore({
  providers: ['googleDrive'],
  onDropped: ({ entry, reason }) => {
    log(`gave up on ${entry.key}: ${reason}`)
  },
})
```

`reason` is one of `notRetryable`, `tooManyAttempts`, `expired`, `queueFull`, `accountChanged` or `discarded`.

You trigger `discarded`, for example from a UI that lets the user give up on a stuck write:

```ts
store.discardPendingWrites(e => e.key === stuck.key)
store.discardPendingWrites()               // all of them
```

For `accountChanged`, see [account switches](#account-switches).

### Making it durable

The default outbox is **in-memory**: queued writes are lost if the app restarts first. Pass storage in production:

```ts
import { MMKV } from 'react-native-mmkv'

const mmkv = new MMKV()

const store = createCloudStore({
  providers: ['icloudKV', 'googleDrive'],
  outboxStorage: {
    getString: key => mmkv.getString(key),
    set: (key, value) => mmkv.set(key, value),
  },
})
```

**Both methods must be synchronous**: the outbox runs on the write path with nowhere to await. MMKV puts a queued write on disk before `setItem` returns. A method that throws, or answers with a promise, is reported through `onError`; the queue lives in memory meanwhile, and the next flush tries the storage again.

A storage that can't be read when the app starts, because the phone is locked for example, is tried again with every call. Once it works, what an earlier run had queued is sent as well, unless this run has written the same key since. Until then reads can't go by that queue, read repair waits, and `migrate()` rejects with `ERR_UNKNOWN`: it might copy what is out of date. If the app is closed before the storage could be read, what this run had queued is lost, and the next one may put an older queued value on top of what this one had stored.

Three entries are stored. `rncs.outbox.v1` is the queue: the keys and values of the writes that wait, as plain JSON (after `codec`, if you use one). `rncs.accounts.v1` is the account each provider was last signed in to, with a note once a second user was noticed, and `rncs.together.v1` which accounts were signed in at the same time. If that must not lie on the device in the clear, use an encrypted storage, such as MMKV with an `encryptionKey`, and return an opaque id rather than an email address from [`getAccountId`](#account-switches).

Give each store a storage of its own, or a key prefix. Stores that share one share the queue of the providers they have in common. What is queued for a provider that a store doesn't list is not its to send: `pendingWrites()`, `discardPendingWrites()` and `flushOutbox()` leave it alone, and it is dropped after 30 days (or `outboxMaxAgeMs`, if that is longer). Writes for a provider that is listed but not registered yet wait for `registerProvider`.

A removal also waits for a provider that is signed out at the time, so the key doesn't come back when it signs in again. The same goes for the old copy of a value that no longer fits a provider. A provider that turns the removal away because of the account (an expired token, a sign-out it had not noticed yet) counts as signed out here, once another provider has removed the key or has the removal queued. This needs the outbox.

Such a removal is for the account the same person has at that provider, which need not be the one used there last. The store knows accounts, not people, and takes those that were signed in at the same time for one person's:

- If it has never seen the two accounts together, it queues nothing, and the key is back when that provider signs in
- If several people use one account (a family with one Google account and an iCloud account each), the removal is for the one who was last seen at that provider, unless another signed-in provider tells them apart. As long as that one can't be asked, the removal waits. When nobody can tell whose old copy of a value that no longer fits it is, that copy stays
- If nobody can say who is signed in, offline for example, the removal waits until somebody can. It goes to the right account then, or is dropped
- For a custom provider without `getAccountId`, or one that reports account changes and has only ever answered null, the removal is kept in memory, only if the provider was signed in at some point since the app started, and is lost on restart. Once the store has noticed a second user on the device, at whatever provider, it queues nothing more for such a one while it is signed out, nor for another provider where only such a one could say whose the removal is

Until it is sent, [reads go by what is queued](#read-fallthrough). What an earlier run of the app has queued counts once the provider confirms that the same account is signed in, so one user's writes are never shown to another one, and never hide another one's keys.

`cloudKitEncrypted` writes are queued in memory only, never in `outboxStorage`, because the value is plaintext until native code encrypts it. They are lost on restart but listed by `pendingWrites()`. Entries an older version persisted are moved to memory and removed from storage on startup.

### Ordering

Operations on the same key and provider run one at a time, so an older queued value can't land on top of a newer direct write. A flush skips entries removed while it waited (by a newer write, `discardPendingWrites` or an account switch). It waits up to 10 seconds for a write to the same key that is still running, and leaves the entry for the next flush after that.

With `timeoutMs`, a timed-out request releases the key while it may still be in flight.

### Surfacing it

```ts
const pending = store.pendingWrites()
// [{ key, value, provider, attempts, nextAttemptAt, enqueuedAt }]

if (pending.length > 0) showPendingBadge(pending.length)
```

What another user has queued is left out, here and in `discardPendingWrites()`, once the store [has noticed](#how-a-switch-is-noticed) who is signed in now. `remaining` of a flush counts it.

## Batch operations

```ts
const pairs = await store.multiGet(['a', 'b', 'c'])     // [['a', '1'], ['b', null], ...]
await store.multiSet([['a', '1'], ['b', '2']])
await store.multiRemove(['a', 'b'])
const all = await store.getAllItems()                   // { a: '1', b: '2' }
const { removed } = await store.clear()
```

These batch **per provider** where the backend supports it. CloudKit's `/records/lookup` and `/records/modify` take arrays, so 200 keys are one request; natively it is one CloudKit operation. `icloudKV` takes the whole batch in one bridge call. Drive has no batch endpoint for content, so each value is its own request, a few at a time, but the file lookups before them are shared: one listing per 50 keys. A provider of your own without batches gets the keys a few at a time as well.

A write or delete that fails for some keys goes through for the rest, also when it is your `codec` that refuses a value. Retryable failures are queued per key; when the call rejects, the error lists the keys in [`failures`](errors.md#batches).

`multiGet` results are positional; a missing key is `[key, null]`, not omitted. A key that a provider cannot read, for example a value that does not decode, says nothing about the others: they are asked for again without it. When no provider can answer for a key, `multiGet` rejects and lists it in `failures`, because `null` would say that it doesn't exist.

Single calls are [gathered on CloudKit](providers/cloudkit.md#batching), those made in the same turn as well as those made while earlier ones are on their way. So a screen full of hooks, or a `Promise.all` over `setItem`, takes a few requests there, with `mirror` and an asynchronous `codec` too. On Drive the file lookups are gathered the same way, and three writes run at a time, however many you make at once. Awaiting one key before asking for the next gathers nothing: use the calls above for that. They also save work offline: every single call that is queued writes the whole [queue](#the-outbox) to `outboxStorage`, `multiSet` writes it once.

`clear()` enumerates with `getAllKeys()` first, so it can't miss a key the way a hardcoded list can. The user's writes still waiting in the outbox are cleared too. What the app saves after the call stays, also while `clear()` is still at work. It rejects if a provider could not list its keys, instead of reporting a partial clear as done.

A provider that is signed out at the time is not asked. What only that provider has stays there, and is back after the next sign-in. If the user wants everything deleted, check `isAvailable()` of each provider first, or [delete provider by provider](recipes.md#turning-it-off-and-deleting-what-is-stored), which rejects for one that is signed out.

## Storage usage

```ts
for (const { provider, usedBytes, totalBytes } of await store.getQuota())
  if (totalBytes != null && usedBytes != null && usedBytes / totalBytes > 0.9)
    warnNearlyFull(provider)
```

Drive reports from `about.get`, the iCloud key-value store against Apple's fixed 1 MB limit. CloudKit has no usage endpoint and reports nothing. `totalBytes` absent means unlimited (for example pooled Workspace storage), not zero.

## Migration

```ts
const { copied, skipped, failed } = await store.migrate({
  from: 'icloudKV',
  to: 'googleDrive',
  onProgress: (done, total) => setProgress(done / total),
})
```

A copy, not a move: the source is **left intact**. Delete it yourself afterward if you mean to.

Failed keys don't stop the run:

| | |
|---|---|
| `copied` | Keys that made it |
| `skipped` | Nothing to copy: the source has no value, or the app has saved another one elsewhere, while the migration ran or still in the queue |
| `failed` | `{ key, error }` for each one that did not |

Pass `continueOnError: false` to stop at the first failure, and `filter` to migrate a subset.

## Account switches

Subscribe once on the store:

```ts
store.onAccountChange(({ provider, identityChanged, status }) => {
  if (identityChanged) dropUserScopedCaches()
})
```

`identityChanged: true` means that another user is signed in. Signing out, and the same user coming back, are reported with `false`. `onRemoteChange` merges the events of every provider the same way.

The store keeps each user's data apart by itself, with or without a listener:

- A call belongs to the user who was signed in when you made it. If another one signs in before it is done, it rejects with [`ERR_CANCELLED`](errors.md), or with `ERR_ACCOUNT_UNDETERMINED` where nobody can tell if it is another one, and nothing of it reaches the new account
- A write is still finished at the providers whose user has not changed, and rejects only if none of them has taken it. After an iCloud switch it goes on to Drive and to CloudKit over REST, or is queued for them, and what was left to do in iCloud is reported through `onDropped`. After a switch at Drive, what was left to do there [waits in the queue](#what-happens-to-the-queue) for the user it belongs to
- A provider that nobody was signed in to when you made the call has no part in it, even if somebody signs in before it is done
- A provider further down the list is asked who is signed in only once the call gets to it, if the call may not need it at all. So it is for a read without [`resolve`](#resolve), and for a `failover` write when that provider has not been used since the app started
- A queued write remembers its account. A flush asks who is signed in before every batch and drops the writes of anybody else, reported through `onDropped` with reason `accountChanged`. That also catches a switch while the app was not running
- Whatever the providers have cached goes: availability, Drive file ids

### How a switch is noticed

| Provider | Reports a switch | Names the account |
|---|---|---|
| `icloudKV`, `cloudKit` and `cloudKitEncrypted` natively | At once, from the system | Always, also offline: the id is the device's own record of the iCloud account |
| `googleDrive` | When the store asks, with the next operation | From `getAccountId` in [`configureGoogleDrive`](providers/google-drive.md#who-is-signed-in) if you pass it, otherwise by asking Drive, which needs the network |
| `cloudKit` over REST | When the store asks, with the next operation | From `getAccountId` in [`configureCloudKit`](providers/cloudkit.md#who-is-signed-in) if you pass it, otherwise by asking CloudKit once per sign-in, which needs the network |
| A provider of your own | With `onAccountChange`, if it has it | With `getAccountId`, if it has it |

Give a provider of your own `getAccountId` if several people may use the device. Without it nobody can tell who its user is, and the store takes them for the person who is signed in elsewhere until it notices a second user on the device. It can't notice one who has signed in to such a provider while the app was closed.

For Drive and CloudKit over REST the event comes with the first operation after your own sign-in, not at the sign-in itself. Call `store.getAllKeys()` or any other read, or [`refresh()`](hooks.md) of a hook, right after it if a screen should follow at once.

One iCloud switch is one event, although every Apple provider in the store hears of it. It carries the status of the provider that noticed first. A plain status change is reported by the provider whose status it is.

### What happens to the queue

An iCloud switch empties the queue of the Apple providers, and of a provider of your own that can neither name an account nor report a switch. What waits for any other provider stays, for Drive or CloudKit over REST for example. It has a user of its own, who need not have changed: a flush asks for the account, or the provider reports it. In the same way, a switch that a provider of your own reports does not concern iCloud.

Offline a provider may not be able to say who is signed in. A write queued then goes to the user of the moment it was made, as soon as that can be told:

- If the provider reports switches, the write carries the account named earlier in the same run
- Otherwise the provider is asked later who it was at the time, and the write waits as long as it can't be reached
- If it doesn't know any more, because the token has expired since, the other providers of the call are asked whose [account there](#making-it-durable) it was. Where more than one account has been used, the write waits for them too. If they don't know either, it goes to the user signed in then, or is dropped if somebody else was on record
- A write left without an account by an earlier run goes to the user named next if nobody else was on record. If somebody was, it is dropped, because nobody could tell whose it is

While the provider names nobody, a flush sends nothing queued for it, except writes without an account where no account was ever on record. A write without an account is dropped at a sign-out where the provider can name accounts, for the same reason.

The queue holds one write per key and provider. When a user saves over a key for which another user's write still waits, that write is given up and reported as `accountChanged` too, as soon as it is known whose the two are.

The first write after an iCloud switch that happened before the app listened to the store can reject with `ERR_CANCELLED`: the system's event arrives while it runs. Make it again.

Restoring the app's data to another device (a device backup, a transfer) may bring the queue along, and the iCloud id can differ between devices. Writes queued for the iCloud providers on the old device may then be dropped as another account's instead of sent.

### `cloudKit` and remote changes

`cloudKit` reports account changes but **not** remote data changes: `cloudKit.onRemoteChange` is `undefined`. That would need a `CKDatabaseSubscription` over APNs. `icloudKV` and `googleDrive` report changes.

### Letting go of a store

`store.dispose()` releases the subscriptions, stops auto-flush and forgets the listeners. Calls that are running go on to their end, and so does read repair. The store can still be used afterwards; it then follows account changes for as long as each call takes.

## Keys

A key must work as an `NSUbiquitousKeyValueStore` key, a CloudKit `recordName` and a Drive filename at once, and their rules differ. The store checks before the request:

```ts
await store.setItem('settings/theme', 'dark')
// ERR_INVALID_KEY: a key may contain only ASCII letters, digits, and . _ -
```

Without the check, CloudKit would answer `BAD_REQUEST`, mapped to a misleading `ERR_CONTAINER_MISCONFIGURED`.

Each rule applies only when its provider is in your list:

| Rule | Applies when |
|---|---|
| Non-empty | always |
| ASCII letters, digits, `.`, `_`, `-` only | `cloudKit` / `cloudKitEncrypted` configured |
| No leading `_` | `cloudKit` / `cloudKitEncrypted` configured |
| At most 255 characters | `cloudKit` / `cloudKitEncrypted` configured |
| At most 64 **UTF-8 bytes** | `icloudKV` configured |

`settings/theme` is fine with `icloudKV` alone, but not once `cloudKit` joins.

For keys you don't control (a filename, user input):

```ts
import { sanitizeKey } from 'react-native-cloud-sync'

await store.setItem(sanitizeKey('My Report (2024).pdf'), json)
```

A legal key comes back unchanged. Any other is cleaned, truncated if needed, and suffixed with `--` plus 20 characters of the original's SHA-256, so `a b` and `a-b`, or long keys sharing a prefix, stay distinct, and nobody can pick a name that comes out as another key. `maxBytes` (default 64) below 22 throws a `RangeError`.

Pass `validateKeys: false` to skip the check when your keys are known good.

## Encrypting at rest

Drive's `appDataFolder` is plaintext to anyone holding the account's OAuth token. Encrypt values with `codec`:

```ts
createCloudStore({
  providers: ['googleDrive'],
  codec: {
    encode: (value, key) => encrypt(value, keyFor(key)),
    decode: (value, key) => decrypt(value, keyFor(key)),
  },
})
```

- No cipher ships; bring your own and manage the keys.
- Values only, never keys (`getAllKeys()`, tiering and read repair need cleartext keys).
- Both functions must give a string, or a promise of one. Anything else is an error: `ERR_UNKNOWN`, not a value that reads as absent
- Encoding runs before tiering, so an inflating codec shrinks your effective `kvMaxBytes`.
- Decoding runs before resolvers, so they compare plaintext.

CloudKit also has native end-to-end encryption with no key management. See [Encryption](encryption.md) for which to use.

## Timeouts

```ts
createCloudStore({ providers: ['cloudKit'], timeoutMs: 15_000 })
```

Every request has a limit of its own already:

| | Limit |
|---|---|
| CloudKit, natively | 60 s without an answer, 2 minutes in total |
| CloudKit over REST | 30 s, `timeoutMs` in `configureCloudKit` |
| Google Drive | 60 s (one request can be an 8 MiB chunk), `timeoutMs` in `configureGoogleDrive` |

`timeoutMs` of the store is shorter or longer than that as you like, and is for one call to one provider. That includes `isAvailable()`, which runs before every operation, so a slow provider doesn't hold up a read that could fall through to another.

`ERR_TIMEOUT` is retryable; with the outbox on, a write that timed out is queued, not lost.

A provider or `codec` of your own that never settles is only covered by the store's `timeoutMs`, and a codec not even by that. Make sure they do.

## Registering another provider

```ts
import { createMemoryProvider } from 'react-native-cloud-sync/testing'

const fake = createMemoryProvider()
store.registerProvider(fake)
```

For the in-memory test double, or your own provider implementing [`CloudProvider`](API.md#the-provider-contract).
