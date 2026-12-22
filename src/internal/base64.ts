/**
 * Base64 encode/decode for the Drive binary-file path.
 *
 * Hand-rolled rather than `Buffer` or `atob`/`btoa`: neither is guaranteed to
 * exist in a Hermes runtime, and this package ships with zero runtime
 * dependencies (see `googleDriveFiles` for why - the file adapter itself is
 * injected, in base64, for the same reason). A chunk is a few MB at most, so a
 * lookup-table implementation is fast enough without needing a native module.
 */

const CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** `CHARS[c]` -> its 6-bit value, indexed by char code. -1 for anything else. */
const DECODE_TABLE = (() => {
  const table = new Int16Array(128).fill(-1)
  for (let i = 0; i < CHARS.length; i++) table[CHARS.charCodeAt(i)] = i
  return table
})()

/** `CHARS` as char codes, so encoding fills a byte buffer instead of joining strings. */
const ENCODE_TABLE = Uint8Array.from(CHARS, c => c.charCodeAt(0))

const PADDING = 61 // '='

/** Output characters per `String.fromCharCode` call; engines cap the argument count. */
const ENCODE_BLOCK = 8192

export function bytesToBase64(bytes: Uint8Array): string {
  const len = bytes.length
  const block = new Uint8Array(ENCODE_BLOCK)
  let out = ''
  let p = 0

  // An 8 MiB chunk is 11 million characters. Collecting them one string each
  // allocated an array of that size per chunk; a small reused buffer does not.
  for (let i = 0; i < len; i += 3) {
    const left = len - i
    const b0 = bytes[i]
    const b1 = left > 1 ? bytes[i + 1] : 0
    const b2 = left > 2 ? bytes[i + 2] : 0

    block[p] = ENCODE_TABLE[b0 >> 2]
    block[p + 1] = ENCODE_TABLE[((b0 & 0x03) << 4) | (b1 >> 4)]
    block[p + 2] = left > 1 ? ENCODE_TABLE[((b1 & 0x0f) << 2) | (b2 >> 6)] : PADDING
    block[p + 3] = left > 2 ? ENCODE_TABLE[b2 & 0x3f] : PADDING
    p += 4

    if (p === ENCODE_BLOCK) {
      out += fromCodes(block)
      p = 0
    }
  }

  return p === 0 ? out : out + fromCodes(block.subarray(0, p))
}

function fromCodes(codes: Uint8Array): string {
  return String.fromCharCode.apply(null, codes as unknown as number[])
}

export function base64ToBytes(base64: string): Uint8Array {
  // Strip whitespace some fs libraries insert into long base64 strings, and
  // any padding - length is derived from the real character count instead.
  const clean = /\s/.test(base64) ? base64.replace(/\s/g, '') : base64
  let len = clean.length
  if (len > 0 && clean.charCodeAt(len - 1) === PADDING) len -= 1
  if (len > 0 && len < clean.length && clean.charCodeAt(len - 1) === PADDING) len -= 1
  // One leftover character carries 6 bits - not a byte. Real base64 never
  // ends that way, so it is truncated or not base64 at all.
  if (len % 4 === 1) throw invalidBase64()

  const bytes = new Uint8Array(Math.floor((len * 3) / 4))
  const whole = len - (len % 4)
  let p = 0

  // Anything outside the alphabet is rejected, never decoded. Mapping it to -1
  // used to write `0xFC`-style garbage, so a corrupted chunk from a file
  // adapter became a corrupted upload or restore with no error anywhere. -1 has
  // every bit set, so OR-ing a group together shows it in the sign.
  for (let i = 0; i < whole; i += 4) {
    const e0 = sextet(clean.charCodeAt(i))
    const e1 = sextet(clean.charCodeAt(i + 1))
    const e2 = sextet(clean.charCodeAt(i + 2))
    const e3 = sextet(clean.charCodeAt(i + 3))
    if ((e0 | e1 | e2 | e3) < 0) throw invalidBase64()

    bytes[p] = (e0 << 2) | (e1 >> 4)
    bytes[p + 1] = ((e1 & 0x0f) << 4) | (e2 >> 2)
    bytes[p + 2] = ((e2 & 0x03) << 6) | e3
    p += 3
  }

  if (whole < len) {
    const e0 = sextet(clean.charCodeAt(whole))
    const e1 = sextet(clean.charCodeAt(whole + 1))
    const e2 = len - whole === 3 ? sextet(clean.charCodeAt(whole + 2)) : 0
    if ((e0 | e1 | e2) < 0) throw invalidBase64()

    bytes[p] = (e0 << 2) | (e1 >> 4)
    if (len - whole === 3) bytes[p + 1] = ((e1 & 0x0f) << 4) | (e2 >> 2)
  }

  return bytes
}

/** The 6-bit value of a char code, or -1 when it is not in the alphabet. */
function sextet(code: number): number {
  return code < 128 ? DECODE_TABLE[code] : -1
}

function invalidBase64(): TypeError {
  return new TypeError('[RNCloudSync] base64ToBytes: input is not valid base64.')
}
