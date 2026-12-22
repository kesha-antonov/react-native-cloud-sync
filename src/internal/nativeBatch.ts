import { batchError, normalizeError } from '../errors'
import type { BatchFailureNative, RecordNative } from '../specs/NativeRNCloudSync'
import type { ProviderName } from '../types'
import { requireNativeModule } from './nativeModule'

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
  toKey?: (name: string) => string
): Promise<(ValueWithMeta | null)[]> {
  if (names.length === 0) return []
  const records = await requireNativeModule().ckGetRecords(recordType, names, null, encrypted)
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
