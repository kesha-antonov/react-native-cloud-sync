/**
 * The `GoogleDriveByteAdapter` reference implementation, on modern
 * `expo-file-system`.
 *
 * `googleDriveFiles` deliberately has no filesystem dependency of its own - it
 * is the one API in this package that needs the host app to supply I/O. That
 * makes it the one API most likely to be wired up wrong, which is why the
 * example app carries a working version rather than leaving it to the docs.
 */

import { File, Paths } from 'expo-file-system'

import { configureGoogleDriveFiles } from 'react-native-cloud-sync'

export function installExpoFileAdapter() {
  configureGoogleDriveFiles({
    statSize: async (uri) => {
      const file = new File(uri)
      // `size` is 0 then, and on Android `open()` creates the file: an empty one
      // would take the place of the backup.
      if (!file.exists) throw new Error(`There is no file at ${uri}`)
      return file.size
    },

    readBytes: async (uri, position, length) => {
      const handle = new File(uri).open()
      try {
        // A seekable handle is the whole point: a chunk costs its own bytes and
        // nothing more, so a 500 MB file never lands in memory as a string.
        handle.offset = position
        return await handle.readBytes(length)
      }
      finally {
        // An open handle blocks the file from being moved or deleted.
        handle.close()
      }
    },

    writeBytes: async (uri, bytes) => {
      const file = new File(uri)
      file.create({ intermediates: true, overwrite: true })
      const handle = file.open()
      try {
        await handle.writeBytes(bytes)
      }
      finally {
        handle.close()
      }
    },

    appendBytes: async (uri, bytes) => {
      const handle = new File(uri).open()
      try {
        handle.offset = handle.size ?? 0
        await handle.writeBytes(bytes)
      }
      finally {
        handle.close()
      }
    },
  })
}

/**
 * A URI in the cache directory, joined by `File` rather than by concatenation -
 * `Directory.uri` carrying (or not carrying) a trailing slash is not something
 * to guess at.
 */
export function scratchUri(name: string): string {
  return new File(Paths.cache, name).uri
}

/**
 * Writes a file of `megabytes` pseudo-random bytes, for exercising a transfer
 * large enough that chunking and progress actually mean something.
 */
export function makeTestFile(name: string, megabytes: number): string {
  const file = new File(Paths.cache, name)
  file.create({ intermediates: true, overwrite: true })

  const handle = file.open()
  try {
    const block = new Uint8Array(1024 * 1024)
    for (let i = 0; i < block.length; i++) block[i] = i & 0xff
    for (let mb = 0; mb < megabytes; mb++) handle.writeBytesSync(block)
  }
  finally {
    handle.close()
  }

  return file.uri
}

export function fileSize(uri: string): number {
  return new File(uri).size
}

export function deleteIfPresent(uri: string): void {
  const file = new File(uri)
  if (file.exists) file.delete()
}
