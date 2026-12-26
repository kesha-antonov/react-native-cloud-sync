import { CloudSyncError, ErrorCode } from '../errors'
import { base64ToBytes, bytesToBase64 } from './base64'

/**
 * Local file I/O for `googleDriveFiles`, and for `cloudKitAssets` over REST,
 * supplied by the host app rather than this package depending on a filesystem
 * library.
 *
 * base64 in and out, because that is what most React Native filesystem
 * libraries offer for a chunked read or write. For one that deals in bytes
 * there is {@link GoogleDriveByteAdapter}.
 */
export interface GoogleDriveFileAdapter {
  /** Size in bytes of the local file at `uri`. Has to reject when there is none: with 0 an empty file is saved. */
  statSize: (uri: string) => Promise<number>
  /** Reads `length` bytes starting at `position` from the local file at `uri`, base64-encoded. */
  readChunk: (uri: string, position: number, length: number) => Promise<string>
  /** Creates (or overwrites) the local file at `uri` with these base64-encoded bytes. */
  writeChunk: (uri: string, base64: string) => Promise<void>
  /** Appends base64-encoded bytes to a file `writeChunk` already created. */
  appendChunk: (uri: string, base64: string) => Promise<void>
}

/**
 * The same in bytes, for a library that works with them, such as `expo-file-system`.
 *
 * Nothing is converted on the way then. Hermes has no JIT, so turning a chunk of
 * 8 MiB into base64 and back holds up the JavaScript thread for a second or more.
 */
export interface GoogleDriveByteAdapter {
  /** Size in bytes of the local file at `uri`. Has to reject when there is none: with 0 an empty file is saved. */
  statSize: (uri: string) => Promise<number>
  /** Reads `length` bytes starting at `position` from the local file at `uri`. */
  readBytes: (uri: string, position: number, length: number) => Promise<Uint8Array>
  /** Creates (or overwrites) the local file at `uri` with these bytes. */
  writeBytes: (uri: string, bytes: Uint8Array) => Promise<void>
  /** Appends bytes to a file `writeBytes` already created. */
  appendBytes: (uri: string, bytes: Uint8Array) => Promise<void>
}

export type LocalFileAdapter = GoogleDriveFileAdapter | GoogleDriveByteAdapter

/** A piece of a file as it came: its bytes, or the base64 of them. */
export type FilePiece = Uint8Array | string

/** How many bytes a piece has. */
export function lengthOf(piece: FilePiece): number {
  if (typeof piece !== 'string') return piece.length
  const padding = piece.endsWith('==') ? 2 : Number(piece.endsWith('='))
  return piece.length / 4 * 3 - padding
}

function failed(message: string): CloudSyncError {
  return new CloudSyncError(ErrorCode.UNKNOWN, `[RNCloudSync] ${message}`)
}

export async function sizeOfFile(adapter: LocalFileAdapter, uri: string): Promise<number> {
  const size: unknown = await adapter.statSize(uri)
  if (typeof size === 'number' && Number.isSafeInteger(size) && size >= 0) return size
  throw failed(`The file adapter's statSize answered ${String(size)}, which is no file size. Is the file there?`)
}

/**
 * The `length` bytes of a local file that begin at `position`. A library may
 * give fewer at a time than it was asked for, so this goes on until it has all.
 */
export async function readFile(
  adapter: LocalFileAdapter, uri: string, position: number, length: number
): Promise<Uint8Array> {
  const read = async (from: number, count: number): Promise<Uint8Array> => 'readBytes' in adapter
    ? await adapter.readBytes(uri, from, count)
    : base64ToBytes(await adapter.readChunk(uri, from, count))

  // Asked for nothing as well, which fails where the file is not there.
  let piece = await read(position, length)
  if (piece.length === length) return piece

  const bytes = new Uint8Array(length)
  let filled = 0
  for (;;) {
    if (piece.length === 0)
      throw failed(`The file ended at byte ${position + filled}, before the ${position + length} it was to have.`)
    if (piece.length > length - filled)
      throw failed(`The file adapter read ${piece.length} bytes when asked for ${length - filled}.`)
    bytes.set(piece, filled)
    filled += piece.length
    if (filled === length) return bytes
    piece = await read(position + filled, length - filled)
  }
}

/** Writes a piece to a local file: as the start of a new one, or behind what is there. */
export async function writeFile(
  adapter: LocalFileAdapter, uri: string, piece: FilePiece, isFirst: boolean
): Promise<void> {
  if ('readBytes' in adapter) {
    const bytes = typeof piece === 'string' ? base64ToBytes(piece) : piece
    await (isFirst ? adapter.writeBytes(uri, bytes) : adapter.appendBytes(uri, bytes))
    return
  }
  const base64 = typeof piece === 'string' ? piece : bytesToBase64(piece)
  await (isFirst ? adapter.writeChunk(uri, base64) : adapter.appendChunk(uri, base64))
}
