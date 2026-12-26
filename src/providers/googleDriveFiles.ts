import { getGoogleDriveClient, getGoogleDriveFileAdapter } from '../config'
import { errorFrom } from '../errors'
import type { DriveChunkSink, DriveChunkSource } from '../internal/googleDriveRest'
import { readFile, sizeOfFile, writeFile } from '../internal/localFiles'
import type { AbortLike } from '../internal/timeout'

const NAME = 'googleDrive' as const

export interface DriveFileProgressEvent {
  bytesTransferred: number
  bytesTotal: number
  /** `bytesTransferred / bytesTotal`, or 0 while `bytesTotal` is still 0. */
  fraction: number
}

export interface DriveFileSaveOptions {
  /** Called repeatedly while the upload is in flight. */
  onProgress?: (e: DriveFileProgressEvent) => void
  /**
   * Cancels the transfer, rejecting with `ERR_CANCELLED`.
   *
   * At once, with the request that is on its way: a chunk of several megabytes
   * can take a minute. Bytes already accepted stay in the resumable session; a
   * later `save` of the same name starts a fresh one. A cancel during the last
   * chunk can come too late for Drive, which has stored the file then.
   *
   * Typed structurally rather than as the DOM `AbortSignal`, so any polyfill
   * works and consumers do not need `lib.dom` in their tsconfig.
   */
  signal?: AbortLike
}

export interface DriveFileFetchOptions {
  /** Called repeatedly while the download is in flight. */
  onProgress?: (e: DriveFileProgressEvent) => void
  /** Cancels the transfer at once, rejecting with `ERR_CANCELLED`. */
  signal?: AbortLike
}

/**
 * Binary files in Drive's `appDataFolder`, for anything too large to hold in
 * memory as a JS string the way `googleDrive.setItem` does - the Android/web
 * equivalent of `cloudKitAssets`' `CKAsset` on Apple platforms.
 *
 * Uploads use Drive's resumable protocol, reading the source in fixed chunks;
 * downloads write in the same fixed chunks. Neither ever holds more than one
 * chunk (8 MiB by default) in memory. Both go through a file adapter
 * (`configureGoogleDriveFiles`) for the actual disk I/O - this package has no
 * filesystem dependency of its own, so the host app supplies one using
 * whichever fs library it already has. See the CloudKit/Google Drive guides
 * for the file adapter's exact contract and setup examples.
 */
export const googleDriveFiles = {
  /** Uploads `fileUri` as `name`, overwriting whatever was there. */
  save: async (
    options: { name: string; fileUri: string } & DriveFileSaveOptions
  ): Promise<void> => {
    const adapter = getGoogleDriveFileAdapter()

    try {
      const open = async (): Promise<DriveChunkSource> => ({
        size: await sizeOfFile(adapter, options.fileUri),
        read: (start, length) => readFile(adapter, options.fileUri, start, length),
      })

      await getGoogleDriveClient().uploadFile(
        options.name, open, forward(options.onProgress), options.signal
      )
    }
    catch (e) {
      throw errorFrom(e, NAME)
    }
  },

  /**
   * Downloads `name` into `destinationUri`, resolving `destinationUri` back
   * once complete, or `null` when no such file exists. `destinationUri` is not
   * touched then, unless another device deletes the file during the download:
   * what has arrived by that time stays there, as after any failure.
   */
  fetch: async (
    options: { name: string; destinationUri: string } & DriveFileFetchOptions
  ): Promise<string | null> => {
    const adapter = getGoogleDriveFileAdapter()

    const sink: DriveChunkSink = {
      write: (piece, isFirst) => writeFile(adapter, options.destinationUri, piece, isFirst),
    }

    try {
      const found = await getGoogleDriveClient().downloadFile(
        options.name, sink, forward(options.onProgress), options.signal
      )
      return found ? options.destinationUri : null
    }
    catch (e) {
      throw errorFrom(e, NAME)
    }
  },
}

function forward(
  onProgress: DriveFileSaveOptions['onProgress']
): ((bytesTransferred: number, bytesTotal: number) => void) | undefined {
  if (onProgress == null) return undefined
  return (bytesTransferred, bytesTotal) =>
    onProgress({
      bytesTransferred,
      bytesTotal,
      fraction: bytesTotal > 0 ? bytesTransferred / bytesTotal : 0,
    })
}
