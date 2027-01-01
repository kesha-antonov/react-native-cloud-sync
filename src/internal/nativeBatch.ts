import { batchError, normalizeError } from '../errors'
import type { BatchFailureNative, RecordNative } from '../specs/NativeRNCloudSync'
import type { ProviderName } from '../types'
import { KV_ZONE } from './cloudKitRest'
import { coalesceKeyValue, type KeyValueCalls } from './coalesce'
import { assertStillSignedIn, noteAccount, readForAccount, requireNativeModule, type Noted } from './nativeModule'

/** A value with the time the server last changed it. */
interface ValueWithMeta { value: string; modifiedAt?: number }

/**
 * Batches over the native module, shared by the three providers that use it.
 *
 * `toKey` turns a record name back into the key the app knows, so a failure
 * names what the app asked for.
 */
export function throwIfFailed(
  failures: BatchFailureNative[],
  provider: ProviderName,
  toKey: (name: string) => string = name => name
): void {
  if (failures.length === 0) return
  throw batchError(failures.map(f => ({ key: toKey(f.key), error: normalizeError(f, provider) })))
}

/** Reads records in one native call, in the order of `names`. */
export async function getNativeRecords(
  recordType: string,
  names: string[],
  encrypted: boolean,
  provider: ProviderName,
  { toKey, zone = KV_ZONE }: { toKey?: (name: string) => string; zone?: string | null } = {}
): Promise<(ValueWithMeta | null)[]> {
  if (names.length === 0) return []
  const records = await requireNativeModule().ckGetRecords(recordType, names, zone, encrypted)
  throwIfFailed(records.filter(isFailure), provider, toKey)

  const byName = new Map(records.map(r => [r.key, r]))
  return names.map((name) => {
    const record = byName.get(name)
    if (record?.value == null) return null
    return record.modifiedAt == null
      ? { value: record.value }
      : { value: record.value, modifiedAt: record.modifiedAt }
  })
}

function isFailure(record: RecordNative): record is RecordNative & BatchFailureNative {
  return record.code != null
}

/**
 * How much CloudKit is asked at once through calls for single keys. It works
 * through the writes to a zone one after another, and the native side has three
 * operations running at a time. What is asked beyond that has to wait there, so
 * it may as well wait here, where it can share a request.
 */
const AT_ONCE = { reads: 3, writes: 1 }

/**
 * The calls of a native provider with those for single keys gathered, see
 * {@link coalesceKeyValue}.
 *
 * The native side sends what it is given for whoever is signed in at the time.
 * That is the moment of the call, as a rule. A call that had to wait notes the
 * account first and is refused when another one is there by the time it goes
 * out. An account that cannot be told is an error, not a reason to send it.
 *
 * A read is checked again when its answer is there, see {@link readForAccount}.
 */
export function gatherNative(calls: KeyValueCalls<unknown>, provider: ProviderName): KeyValueCalls<unknown> {
  function send<T>(noted: Noted | undefined, call: () => Promise<T>): Promise<T> {
    return noted == null ? call() : assertStillSignedIn(noted, provider).then(call)
  }
  function read<T>(noted: Noted | undefined, call: () => Promise<T>): Promise<T> {
    return readForAccount(() => send(noted, call), provider, noted)
  }

  const { getItem, getItemWithMeta, setItem, removeItem, multiGet, multiGetWithMeta, multiSet, multiRemove }
    = coalesceKeyValue<Noted>({
      getItem: (key, noted) => read(noted, () => calls.getItem(key)),
      getItemWithMeta: (key, noted) => read(noted, () => calls.getItemWithMeta(key)),
      setItem: (key, value, noted) => send(noted, () => calls.setItem(key, value)),
      removeItem: (key, noted) => send(noted, () => calls.removeItem(key)),
      multiGet: (keys, noted) => read(noted, () => calls.multiGet(keys)),
      multiGetWithMeta: (keys, noted) => read(noted, () => calls.multiGetWithMeta(keys)),
      multiSet: (entries, noted) => send(noted, () => calls.multiSet(entries)),
      multiRemove: (keys, noted) => send(noted, () => calls.multiRemove(keys)),
    }, { atOnce: AT_ONCE, hold: noteAccount, signInOf: ({ account }) => account })

  return {
    getItem: key => getItem(key),
    getItemWithMeta: key => getItemWithMeta(key),
    setItem: (key, value) => setItem(key, value),
    removeItem: key => removeItem(key),
    multiGet: keys => multiGet(keys),
    multiGetWithMeta: keys => multiGetWithMeta(keys),
    multiSet: entries => multiSet(entries),
    multiRemove: keys => multiRemove(keys),
  }
}
