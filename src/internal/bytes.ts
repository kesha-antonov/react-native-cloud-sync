/**
 * UTF-8 byte length.
 *
 * `String.length` counts UTF-16 code units, which under-reports for any
 * non-ASCII payload - the exact way a "just under the limit" value turns into a
 * server-side rejection.
 *
 * Lives in its own module because both the size-tiering path and the key
 * validator need it, and neither should have to import a REST client to get it.
 */
export function byteLength(s: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s).length

  // Hermes without TextEncoder, and old JSC. Counted by hand rather than through
  // `encodeURIComponent`, which throws on an unpaired surrogate. One of those
  // encodes as U+FFFD, three bytes, exactly as TextEncoder counts it.
  let bytes = 0
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i)
    if (code < 0x80) {
      bytes += 1
    }
    else if (code < 0x800) {
      bytes += 2
    }
    else if (code >= 0xd800 && code <= 0xdbff && isLowSurrogate(s.charCodeAt(i + 1))) {
      bytes += 4
      i += 1
    }
    else {
      bytes += 3
    }
  }

  return bytes
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/**
 * `byteLength(s) <= limit`, without encoding when the answer is already clear.
 *
 * A UTF-16 code unit is one to three UTF-8 bytes, so most values are decided by
 * `s.length` alone. The store asks this for every write and every provider.
 */
export function fitsWithin(s: string, limit: number): boolean {
  if (s.length * 3 <= limit) return true
  if (s.length > limit) return false
  return byteLength(s) <= limit
}
