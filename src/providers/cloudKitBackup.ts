import { assets } from './cloudKit'
import type { AssetProgressEvent } from '../types'

const DEFAULT_RECORD_NAME = 'backup'
const DEFAULT_FIELD_NAME = 'file'

export interface BackupProgressEvent {
  bytesTransferred: number
  bytesTotal: number
  /**
   * `bytesTransferred / bytesTotal`, or 0 while `bytesTotal` is still unknown.
   * `save` knows the size from the first callback (the file is local);
   * `restore` does too, as long as the backup was written by a version of this
   * package that stores the size alongside the asset - older backups fall back
   * to 0 until the transfer completes.
   */
  fraction: number
}

export interface BackupOptions {
  /** CKRecord name identifying this backup. Default `'backup'`. */
  recordName?: string
  /** Asset field name on that record. Default `'file'`. */
  fieldName?: string
  zoneName?: string | null
  /** Called repeatedly while the transfer is in flight, scoped to this call only. */
  onProgress?: (e: BackupProgressEvent) => void
  /**
   * Where `restore` puts the downloaded file. Ignored by `save`.
   *
   * Pass one whenever the user is going to see the result - an export they
   * save to Files, a database they hand to a share sheet. Without it the file
   * lands in the app's temporary directory, which iOS may reclaim at any time
   * and which the user cannot reach. Parent directories are created for you.
   */
  destinationUri?: string
}

/**
 * Backup/restore built on {@link assets} (`CKAsset`), for a single named blob -
 * a database export, an archive, anything too big for a `CKRecord` field.
 *
 * `cloudKitAssets.onProgress` is a global feed shared by every asset transfer
 * in the app, keyed by `recordName`/`fieldName`, so a caller backing up one
 * file would otherwise have to filter it and manage the subscription by hand.
 * This scopes that to the single transfer each call makes, and unsubscribes
 * when it settles - including on failure.
 *
 * Works wherever `cloudKitAssets` does: natively, and over REST with a
 * `destinationUri` and within its size limit.
 */
export const cloudKitBackup = {
  /**
   * Uploads `fileUri` as this backup's CKAsset, overwriting whatever was there.
   */
  save: async (fileUri: string, options: BackupOptions = {}): Promise<void> => {
    const recordName = options.recordName ?? DEFAULT_RECORD_NAME
    const fieldName = options.fieldName ?? DEFAULT_FIELD_NAME

    const unsubscribe = subscribeScoped(recordName, fieldName, options.onProgress)
    try {
      await assets.save({ recordName, fieldName, fileUri, zoneName: options.zoneName })
    }
    finally {
      unsubscribe()
    }
  },

  /**
   * Downloads the backup to a local file path, or resolves `null` when none
   * has been saved yet.
   */
  restore: async (options: BackupOptions = {}): Promise<string | null> => {
    const recordName = options.recordName ?? DEFAULT_RECORD_NAME
    const fieldName = options.fieldName ?? DEFAULT_FIELD_NAME

    const unsubscribe = subscribeScoped(recordName, fieldName, options.onProgress)
    try {
      return await assets.fetch({
        recordName,
        fieldName,
        zoneName: options.zoneName,
        destinationUri: options.destinationUri,
      })
    }
    finally {
      unsubscribe()
    }
  },

  /**
   * Deletes the backup. One that was never saved is not an error.
   *
   * A `save` of it that is still running is cancelled first, so that it does
   * not put the backup back after the delete. Over REST, where it cannot be
   * cancelled, it is waited for.
   */
  remove: async (
    options: Pick<BackupOptions, 'recordName' | 'fieldName' | 'zoneName'> = {}
  ): Promise<void> => {
    const recordName = options.recordName ?? DEFAULT_RECORD_NAME
    await assets.cancel({ recordName, fieldName: options.fieldName ?? DEFAULT_FIELD_NAME })
    await assets.remove({ recordName, zoneName: options.zoneName })
  },

  /**
   * Cancels a `save` or `restore` in progress, rejecting that call with
   * `ERR_CANCELLED`. Resolves true when there was one to cancel.
   *
   * A backup is the transfer users are most likely to want to stop - it is the
   * biggest, and it is the one they start by accident. Takes the same
   * `recordName`/`fieldName` defaults as the call it cancels, so cancelling the
   * default backup is `cloudKitBackup.cancel()`.
   */
  cancel: async (
    options: Pick<BackupOptions, 'recordName' | 'fieldName'> = {}
  ): Promise<boolean> =>
    await assets.cancel({
      recordName: options.recordName ?? DEFAULT_RECORD_NAME,
      fieldName: options.fieldName ?? DEFAULT_FIELD_NAME,
    }),
}

function subscribeScoped(
  recordName: string,
  fieldName: string,
  onProgress: BackupOptions['onProgress']
): () => void {
  if (onProgress == null) return () => undefined

  return assets.onProgress((e: AssetProgressEvent) => {
    if (e.recordName !== recordName || e.fieldName !== fieldName) return
    onProgress({
      bytesTransferred: e.bytesTransferred,
      bytesTotal: e.bytesTotal,
      fraction: e.bytesTotal > 0 ? e.bytesTransferred / e.bytesTotal : 0,
    })
  })
}
