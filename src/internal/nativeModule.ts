import { NativeEventEmitter, NativeModules, Platform, TurboModuleRegistry } from 'react-native'

import type { AccountChangeNativeEvent, Spec } from '../specs/NativeRNCloudSync'
import { cancelled, CloudSyncError, ErrorCode } from '../errors'
import type { AccountChangeEvent, ProviderName, Unsubscribe } from '../types'
import { toAccountStatus } from './enums'

const MODULE_NAME = 'RNCloudSync'

const LINKING_ERROR
  = `[RNCloudSync] The native module doesn't seem to be linked. Make sure you have:\n\n`
    + `  - run 'pod install' (iOS) or rebuilt the app (Android) after installing\n`
    + `  - rebuilt the app after installing, not just restarted Metro\n`
    + `  - not using Expo Go, which cannot load custom native modules\n`

let cached: Spec | null = null
let resolved = false

/**
 * Resolves the native module lazily.
 *
 * New arch exposes it through TurboModuleRegistry; old arch through the
 * NativeModules proxy. Resolution is deferred rather than done at import time
 * so that merely importing this package on a platform without the native module
 * (web, or Android for the iCloud provider) does not throw at bundle-evaluation
 * time - which is exactly the crash cryptoc had to work around with a
 * `Platform.OS === 'ios' ? requireNativeModule(...) : null` guard.
 */
export function getNativeModule(): Spec | null {
  if (resolved) return cached
  resolved = true

  // Everything here is wrapped, because "there is no native module" has to be a
  // `null`, never a throw. react-native-web exports no `TurboModuleRegistry` at
  // all, so on a web build served by webpack/Vite/Next - which, unlike Metro,
  // do not resolve the `.web.ts` platform extension - `TurboModuleRegistry` is
  // `undefined` and calling `.get` on it is a TypeError. That surfaced as a
  // crash inside `cloudKit.isAvailable()`, a method documented as safe to call
  // on a render path.
  try {
    // TurboModuleRegistry.get is safe on the old architecture too: it does not
    // throw (unlike getEnforcing), and finds the module NativeModules has. So
    // which of the two answers says nothing about the architecture.
    const turbo = TurboModuleRegistry?.get<Spec>(MODULE_NAME)
    if (turbo != null) {
      cached = turbo
      return cached
    }
  }
  catch {
    // Fall through to the legacy registry.
  }

  try {
    const legacy = (NativeModules as Record<string, unknown> | undefined)?.[MODULE_NAME]
    if (legacy != null) {
      cached = legacy as Spec
      return cached
    }
  }
  catch {
    // No registry either. Treated as "no native module", same as web.
  }

  cached = null
  return null
}

/** Like {@link getNativeModule} but throws a diagnostic instead of returning null. */
export function requireNativeModule(): Spec {
  const m = getNativeModule()
  if (m == null)
    throw new CloudSyncError(
      ErrorCode.UNSUPPORTED_PLATFORM,
      Platform.OS === 'web'
        ? '[RNCloudSync] This provider requires a native module and is not available on web.'
        : LINKING_ERROR
    )

  return m
}

export function hasNativeModule(): boolean {
  return getNativeModule() != null
}

let legacyEmitter: NativeEventEmitter | null = null

function getLegacyEmitter(): NativeEventEmitter {
  if (legacyEmitter == null)
    // The old-architecture module is an RCTEventEmitter, so it is a valid
    // NativeEventEmitter argument. On Android events always travel over
    // RCTDeviceEventEmitter, which NativeEventEmitter also handles.
    legacyEmitter = new NativeEventEmitter(
      (NativeModules as Record<string, never>)[MODULE_NAME]
    )

  return legacyEmitter
}

/**
 * Event names differ per architecture.
 *
 * Codegen's EventEmitter properties must be named `onSomething`, while the old
 * architecture's `supportedEvents` list uses the bare name. Rather than leak
 * that split into every call site, subscribe through this helper.
 * (react-native-background-downloader carries the same `onDownloadBegin` vs
 * `downloadBegin` split for the same reason.)
 *
 * The module itself tells the architectures apart: only a codegen module has
 * the `onSomething` properties.
 */
export function subscribeNativeEvent<T>(
  newArchName: 'onRemoteChange' | 'onAccountChange' | 'onAssetProgress',
  legacyName: 'remoteChange' | 'accountChange' | 'assetProgress',
  listener: (e: T) => void
): Unsubscribe {
  const m = getNativeModule()
  if (m == null) return () => undefined

  const emitter = m[newArchName] as unknown as
    ((cb: (e: T) => void) => { remove: () => void }) | undefined
  const sub = typeof emitter === 'function'
    ? emitter(listener)
    : getLegacyEmitter().addListener(legacyName, listener as (e: unknown) => void)

  // After the listener is in place: this is what sends it the events that fired
  // before. A native build older than this JS sends without being told.
  if (typeof m.eventsReady === 'function') m.eventsReady(legacyName)

  return () => {
    sub.remove()
  }
}

/**
 * Account events for a provider that the native module backs.
 *
 * iOS reports the key-value store's identity and CloudKit's account apart, and
 * every event names its source. A provider hears its own source. From the other
 * one it hears only that another iCloud user signed in: that concerns both,
 * while a status is true of the source that sent it and of nothing else.
 */
export function subscribeAccountEvents(
  source: 'icloudKV' | 'cloudKit',
  name: ProviderName,
  listener: (e: AccountChangeEvent) => void
): Unsubscribe {
  return subscribeNativeEvent<AccountChangeNativeEvent>('onAccountChange', 'accountChange', (e) => {
    const own = e.provider === source
    if (!own && !e.identityChanged) return
    // With another user, CloudKit sends the key-value store's status along.
    const status = !own && source === 'icloudKV' && e.kvStatus != null ? e.kvStatus : e.status
    listener({ status: toAccountStatus(status), identityChanged: e.identityChanged, provider: name })
  })
}

/**
 * The iCloud account as the device itself knows it: an opaque id that stays the
 * same for one account on this device, or null when nobody is signed in or the
 * native build is too old to tell. No network, so it is known offline as well.
 */
export async function getICloudIdentity(): Promise<string | null> {
  const m = getNativeModule()
  if (typeof m?.kvGetAccountId !== 'function') return null
  return await orNull(m.kvGetAccountId())
}

/**
 * The signed-in iCloud user for the native CloudKit providers.
 *
 * The device's own record of the iCloud account comes first. It is there
 * without the network, so a write that fails offline still says whose it is.
 * CloudKit is asked only where the device has none.
 */
export async function getNativeCloudKitAccount(): Promise<string | null> {
  return await getICloudIdentity() ?? await orNull(requireNativeModule().ckGetUserId())
}

/** Who was signed in when a call was made that had to wait. */
export interface Noted {
  account: Promise<string | null>
  ask: () => Promise<string | null>
}

export function noteAccount(ask = getNativeCloudKitAccount): Noted {
  const account = ask()
  // Looked at when the call goes out. Until then nobody listens.
  account.catch(() => undefined)
  return { account, ask }
}

/** Refuses a call that has waited when somebody else is signed in by now, or when that cannot be told. */
export async function assertStillSignedIn({ account, ask }: Noted, provider: ProviderName): Promise<void> {
  if (await account !== await ask())
    throw cancelled(provider, 'A different account signed in before this call was sent.')
}

/**
 * A read for whoever is signed in now, refused when somebody else is by the time
 * it is answered: an app may be suspended with the answer on its way and come
 * back after a switch. Nobody, or an account that cannot be told, is not
 * somebody else.
 */
export async function readForAccount<T>(
  read: () => Promise<T>,
  provider: ProviderName,
  noted = noteAccount()
): Promise<T> {
  const answer = await read()
  const [was, is] = await Promise.all([noted.account, noted.ask()].map(id => id.catch(() => null)))
  if (was != null && is != null && was !== is)
    throw cancelled(provider, 'A different account signed in before this read was answered.')
  return answer
}

/**
 * Has CloudKit look up who is signed in, without waiting for the answer.
 *
 * The native side tells another user from the same one coming back by the last
 * user it has seen, so it has to see one before the account changes.
 */
export function noteCloudKitUser(): void {
  const m = getNativeModule()
  if (typeof m?.ckGetUserId !== 'function') return
  try {
    Promise.resolve(m.ckGetUserId()).catch(() => undefined)
  }
  catch {
    // Not known yet, which is where things stood.
  }
}

/**
 * A native result that may be absent, as null.
 *
 * A promise the native side resolves with nil arrives as `undefined` on the New
 * Architecture and as `null` on the old one.
 */
export async function orNull<T>(result: Promise<T | null | undefined>): Promise<T | null> {
  return (await result) ?? null
}

/** Exposed for tests and diagnostics only. */
export function __resetNativeModuleCache(): void {
  cached = null
  resolved = false
  legacyEmitter = null
}
