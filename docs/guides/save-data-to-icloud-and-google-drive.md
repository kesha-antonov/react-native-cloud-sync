# Save app data to iCloud and Google Drive

Updated 28.12.2026. Checked with version 0.7.0 of this library and Expo SDK 58.

In React Native you save data to iCloud with a native module over Apple's key-value store, CloudKit or iCloud Drive, because JavaScript has no access to them. On Android the user's own cloud is Google Drive, whose hidden app folder needs a Google sign-in. An app on both platforms usually writes to iCloud on an iPhone without asking anything, and to Google Drive after the user turns the backup on.

You need no server for this, and the data stays in the user's own account.

## Which cloud for which data

| Data | Place | Limit | Sign-in |
|---|---|---|---|
| Settings, progress, small flags on Apple devices | iCloud key-value store | 1 MB and 1024 keys for the whole app | None, the iCloud account of the device |
| Records, lists, documents as JSON | CloudKit private database | 1 MB for a record, more as an asset | None on Apple devices, Apple ID on Android and the web |
| The same data on iOS, Android and the web | Google Drive `appDataFolder` | The user's Drive space | Google account, once |
| Files the user should see | iCloud Drive | The user's iCloud space | None on Apple devices |

The key-value limits are Apple's: see [NSUbiquitousKeyValueStore](https://developer.apple.com/documentation/foundation/nsubiquitouskeyvaluestore). Apple also says not to keep personal or sensitive information there, because the device stores it without encryption. The `appDataFolder` is [hidden from the user and from other apps](https://developers.google.com/workspace/drive/api/guides/appdata), and it is deleted when the user removes your app from their Drive.

AsyncStorage and SQLite are not a backup by themselves: they live on one phone.

## 1. Install and set up iCloud

```sh
npx expo install react-native-cloud-sync
```

Add the config plugin to `app.json`. It writes the iCloud entitlements:

```json
{
  "expo": {
    "plugins": [
      ["react-native-cloud-sync", { "containerIdentifier": "iCloud.com.your.app" }]
    ]
  }
}
```

Then make a development build with `npx expo run:ios`. The library has native code and does not run in Expo Go. Turn on iCloud for the app identifier in the Apple developer account, with the same container. The steps for a bare project are in [Installation](https://kesha-antonov.com/react-native-cloud-sync/installation).

## 2. Save a small value to iCloud

```ts
import { icloudKV } from 'react-native-cloud-sync'

export async function saveTheme(theme: 'light' | 'dark') {
  await icloudKV.setItem('settings.theme', theme)
}

export async function loadTheme() {
  // null means only that nothing was saved. Any failure throws
  return await icloudKV.getItem('settings.theme') ?? 'light'
}

export function onThemeChangedElsewhere(reload: () => void) {
  return icloudKV.onRemoteChange?.(({ keys }) => {
    if (keys.includes('settings.theme')) reload()
  })
}
```

The value comes to the user's other iPhones, iPads and Macs by itself. iCloud decides when: count on it for settings, not for a chat.

## 3. Connect Google Drive

Drive needs a token from a Google sign-in. Any library will do, here `@react-native-google-signin/google-signin`:

```js
import { GoogleSignin } from '@react-native-google-signin/google-signin'
import { configureGoogleDrive } from 'react-native-cloud-sync'

GoogleSignin.configure({
  scopes: ['https://www.googleapis.com/auth/drive.appdata'],
  webClientId: WEB_CLIENT_ID,
  iosClientId: IOS_CLIENT_ID,
})

configureGoogleDrive({
  getAccessToken: async () => (await GoogleSignin.getTokens()).accessToken,
  onAuthExpired: () => showReconnectButton(),
})

// On the button "Back up to Google Drive"
await GoogleSignin.hasPlayServices()
await GoogleSignin.signIn()
```

The `drive.appdata` scope sees only the app's own folder, never the user's documents. Google lists it as non-sensitive.

## 4. One backup on both platforms

A store writes to both places and reads the newest copy, so a user who moves from an iPhone to an Android phone finds the data in Drive:

```ts
import { createCloudStore, requiresUserAction, resolveByTimestamp } from 'react-native-cloud-sync'
import type { OutboxStorage } from 'react-native-cloud-sync'

export interface Backup {
  updatedAt: number
  notes: { id: string; text: string }[]
}

export function createBackup(outboxStorage: OutboxStorage) {
  const store = createCloudStore({
    providers: ['cloudKit', 'googleDrive'],
    writeMode: 'mirror',
    resolve: resolveByTimestamp('updatedAt'),
    outboxStorage,
  })

  return {
    async save(notes: Backup['notes']) {
      const backup: Backup = { updatedAt: Date.now(), notes }
      try {
        await store.setItem('backup', JSON.stringify(backup))
        return 'saved'
      }
      catch (error) {
        // Signed out or no space left: only the user can help
        if (requiresUserAction(error)) return 'ask-user'
        throw error
      }
    },

    async load(): Promise<Backup | null> {
      const raw = await store.getItem('backup')
      return raw == null ? null : JSON.parse(raw)
    },
  }
}
```

- `mirror` writes to every provider that is available, so Drive is skipped until the user connects it
- `resolveByTimestamp` compares the `updatedAt` you put in the data
- `outboxStorage` keeps writes made offline until they can be sent. It has to be synchronous, for example MMKV: `{ getString: key => mmkv.getString(key), set: (key, value) => mmkv.set(key, value) }`

## 5. Restore without losing data

The first start on a new phone is where backups get destroyed: the app is empty, saves its empty state and overwrites the good copy. Load first, and save only after that has worked:

1. Call `load()` before anything is saved
2. Got data: show it, or ask when the phone has data too
3. Got `null`: the clouds that answered have no backup. If Google Drive is not connected yet, offer "Restore from Google Drive" first, then start saving
4. Got an error: do not save yet, try again later. "Offline" is not "empty"

That is why the library throws instead of returning `null` when something went wrong. More on this in [Recipes](https://kesha-antonov.com/react-native-cloud-sync/recipes).

## What this does not do

- It is not a real-time database. Two people editing one document need a server
- It does not merge two versions of an object: the newest copy wins, unless you give your own `resolve`
- It does not back up Android users without a Google account
- CloudKit on Android asks for an Apple ID, and its token lasts up to two weeks, so take Google Drive for sync there

If you need files rather than keys, [react-native-cloud-storage](https://github.com/kuatsu/react-native-cloud-storage) has an API close to a file system over iCloud and Google Drive (3.3.0, checked on 28.12.2026). The differences are in [Comparison](https://kesha-antonov.com/react-native-cloud-sync/comparison).

## Questions

### Can I use iCloud in Expo?

Yes, in a development build or a store build. Expo Go cannot have your iCloud entitlement or the native module.

### Can I use iCloud on Android?

There is no iCloud system API on Android. CloudKit has a web API that works there after the user signs in with an Apple ID. For most apps Google Drive is the simpler way on Android.

### Does the data stay after the app is deleted?

Yes, it belongs to the user's account and not to the app on the phone. The user can delete it in the settings of iCloud or Google Drive.

### Is the data encrypted?

It goes over HTTPS and both clouds encrypt it on their servers. For data that Apple and Google must not be able to read, use `cloudKitEncrypted` or your own codec: see [Encryption](https://kesha-antonov.com/react-native-cloud-sync/encryption).
