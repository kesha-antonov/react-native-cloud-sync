import {
  cancelled,
  CloudSyncError,
  ErrorCode,
  isCloudSyncError,
  isRetryable,
  normalizeError,
} from '../errors'
import { readEach, writeEach } from './batches'
import { coalesce } from './coalesce'
import { createLimiter, mapLimit, READ_CONCURRENCY, WRITE_CONCURRENCY } from './concurrency'
import { assertValue, isWellFormed } from './keys'
import { type FilePiece, lengthOf } from './localFiles'
import { isNetworkFailure } from './networkFailure'
import { clampRetryAfterMs, withoutSecrets } from './records'
import {
  abortableRequest, callApp, isRecent, isTimeout, pause, throwIfAborted, unlessAborted, withTimeout, type AbortLike,
} from './timeout'

/**
 * Google Drive `appDataFolder` REST client.
 *
 * `appDataFolder` is a hidden per-app, per-Google-account folder: nothing shows
 * up in the user's visible Drive, and the data is tied to the Google account
 * rather than the device or install, so reinstalling the app or switching
 * devices doesn't lose it. It goes away only if the user disconnects the app
 * from their Drive account or deletes the data folder directly - Google
 * documents both as the ways this folder is actually removed.
 *
 * Auth is deliberately injected rather than owned. The library does not depend
 * on `@react-native-google-signin/google-signin` (or any other sign-in library),
 * so the host app keeps control of the consent flow, and the same client works
 * unchanged in a browser where that library does not apply.
 */

export interface GoogleDriveConfig {
  /**
   * Returns a valid OAuth access token with the `drive.appdata` scope, or null
   * if the user is not connected. Called before every request, so implementers
   * should refresh silently here rather than caching a stale token. While one
   * call is running there is no other: whoever needs the token waits for it.
   *
   * What it rejects with counts as nobody being signed in, except for a failure
   * of the network. A token that expired offline cannot be replaced, and the
   * user is still there: their writes are queued. Pass on what the sign-in
   * library rejects with, or reject with `ERR_NETWORK_UNAVAILABLE`.
   */
  getAccessToken: () => Promise<string | null> | string | null
  /**
   * Called when Drive rejects the token, so the host can prompt for reconnect.
   * Once per token, however many requests come back refused with it. Until
   * `getAccessToken` returns another one the provider reports itself signed out.
   */
  onAuthExpired?: () => Promise<void> | void
  /**
   * Who is signed in, as the app knows it: any id that stays the same for one
   * Google account and differs for another, for example the user id from the
   * sign-in library. Null when nobody is.
   *
   * Without it the provider asks Drive, which needs the network: a write that
   * fails offline right after the app switched accounts cannot be told from
   * one made under the account before. With it the answer is there at once.
   */
  getAccountId?: () => Promise<string | null> | string | null
  fetchImpl?: typeof fetch
  /**
   * Bytes per chunk for `uploadFile`/`downloadFile`. Default 8 MiB.
   *
   * Must be a multiple of 256 KiB (262144) - Google's resumable upload
   * protocol requires that for every chunk but the last. Lowered in tests to
   * exercise the multi-chunk path without a multi-MB fixture.
   */
  chunkBytes?: number
  /**
   * What to do when `appDataFolder` holds more than one file with the same
   * name. Default `'newest'`.
   *
   * Drive names are not unique - it is a file store with ids, not a key-value
   * store - so two devices creating the same key while both are offline
   * genuinely produce two files. Picking whichever the API happened to list
   * first is the worst option: the choice is unspecified, so two devices can
   * settle on different files and diverge permanently with no error anywhere.
   *
   * `'newest'` picks the most recently modified, which every device agrees on.
   * `'error'` raises {@link ErrorCode.CONFLICT} instead, for apps that would
   * rather reconcile explicitly than have one copy quietly win.
   */
  onDuplicateName?: 'newest' | 'error'
  /**
   * Abandon a request that has not answered in this long. Default 60000.
   *
   * Longer than the CloudKit client's because one "request" here can be a whole
   * 8 MiB chunk on a slow connection. `fetch` in React Native has no timeout of
   * its own, so without this a dead socket hangs the transfer forever.
   *
   * Also how long the functions given here may take to answer.
   */
  timeoutMs?: number
  /**
   * The largest value `getItem` and the batch reads fetch, in bytes. Default
   * 67108864 (64 MiB).
   *
   * A value is read into memory whole, as one string, and the key-value calls
   * share their folder with `uploadFile`. Without a ceiling, reading a key that
   * names a large uploaded file ends the app instead of failing. A larger file
   * rejects with `ERR_PAYLOAD_TOO_LARGE` before it is downloaded: fetch it
   * with `downloadFile`.
   */
  maxValueBytes?: number
  /**
   * Persists `uploadFile`'s resumable-session URI across process restarts.
   *
   * Without this, the session lives only in memory: a process killed mid-upload
   * loses it, and the next `uploadFile` for the same name starts over from byte
   * 0 even though Drive still has the bytes already accepted. With it, the next
   * call finds the persisted session, asks Drive for the real offset, and
   * resumes from there instead.
   *
   * A tiny JSON record, not file I/O - back it with AsyncStorage, MMKV, or a
   * single row in whatever the host app already uses. Optional; omitting it
   * keeps today's in-memory-only behaviour.
   */
  sessionStore?: GoogleDriveSessionStore
}

/** What `uploadFile` needs to resume a resumable-upload session later. */
export interface GoogleDriveUploadSession {
  sessionUrl: string
  /** The source size the session was started against - resuming into a file
   *  that has since changed size would corrupt it, so a mismatch is treated
   *  as "start fresh" rather than resumed. */
  size: number
  /**
   * How many bytes from the start of the file {@link hash} covers. Always at
   * least as many as were sent.
   */
  hashedBytes: number
  /**
   * Fingerprint of those bytes. A file edited in place keeps its size - a
   * SQLite database does - and resuming into it would upload the beginning of
   * one version and the end of another.
   */
  hash: number
  /** The Google account it belongs to. A session with none is not resumed. */
  accountId?: string
}

/**
 * Host-supplied persistence for in-flight `uploadFile` sessions, keyed by the
 * Drive file name. See {@link GoogleDriveConfig.sessionStore}.
 */
export interface GoogleDriveSessionStore {
  get: (name: string) => Promise<GoogleDriveUploadSession | null>
  set: (name: string, session: GoogleDriveUploadSession) => Promise<void>
  remove: (name: string) => Promise<void>
}

const FILES_URL = 'https://www.googleapis.com/drive/v3/files'
const UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files'
const ABOUT_URL = 'https://www.googleapis.com/drive/v3/about'
const CHANGES_URL = 'https://www.googleapis.com/drive/v3/changes'
const DEFAULT_CHUNK_BYTES = 8 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 60_000
/** The default of {@link GoogleDriveConfig.maxValueBytes}. */
const DEFAULT_MAX_VALUE_BYTES = 64 * 1024 * 1024
/** Access tokens whose account is remembered: the one in use and the few before it. */
const MAX_KNOWN_TOKENS = 4
/**
 * How long a token Drive answered 401 for counts as no token at all. Nothing
 * turns an expired token back into a valid one, but one refused by mistake is
 * tried again after this.
 */
const REFUSED_TOKEN_TTL_MS = 5 * 60_000
/**
 * What `getTokens()` of `@react-native-google-signin/google-signin` on Android
 * rejects a question with when somebody asks the next one.
 */
const REPLACED = 'ASYNC_OP_IN_PROGRESS'
const REPLACED_TRIES = 5
const REPLACED_WAIT_MS = 100
/**
 * How long the file found for a name is taken for the only one. Another device
 * may have made a second one meanwhile, and nothing but a listing shows that.
 */
const FOUND_FILE_TTL_MS = 5 * 60_000
/** How many of this client's own deletes to recognise in the change feed. */
const MAX_OWN_DELETES = 5000
/** How long the changes wait for a write of this client that is still running, to tell whether they are its own. */
const OWN_WRITE_WAIT_MS = 10_000
/** Whole-file downloads to start before giving up on a file that keeps changing. */
const MAX_DOWNLOAD_ATTEMPTS = 3
/** Tries in a row that may get a transfer no further before it is given up. */
const MAX_FUTILE_TRIES = 5
/** The pause after the first of them. Each one after that is twice as long. */
const FIRST_PAUSE_MS = 1000
/** The `serverErrorCode` of an upload that got no further, without a failure to blame. */
const STALLED = 'UPLOAD_STALLED'
/** A range that takes too long to download is halved, but not below this. */
const MIN_RANGE_BYTES = 256 * 1024
/** The place of a write among those to the same name. */
interface Turn {
  /** Runs the write when those before it are done. Those after it start when it is done as well. */
  take: <T>(write: () => Promise<T>) => Promise<T>
  /** Gives the place up if it was not taken: those after it start when those before it are done. */
  pass: () => void
}

/** A local file `uploadFile` reads from, in fixed-size pieces. */
export interface DriveChunkSource {
  size: number
  /** Resolves with exactly `length` bytes, or rejects. */
  read: (start: number, length: number) => Promise<Uint8Array>
}

/** A local file `downloadFile` writes into, one piece at a time. */
export interface DriveChunkSink {
  write: (piece: FilePiece, isFirst: boolean) => Promise<void>
}

interface ItemWithVersion { value: string; modifiedAt?: number; version?: string }

/** What is remembered about a file besides its id. `size` is for {@link GoogleDriveConfig.maxValueBytes} only. */
interface FileMeta { modifiedAt?: number; version?: string; size?: number }

interface DriveFile {
  id: string
  name: string
  /** RFC 3339. Requested explicitly - Drive omits it unless `fields` asks. */
  modifiedTime?: string
  /** Drive's version counter. Increments on every server-side change to the
   *  file, not just content - a rename bumps it too. */
  version?: string
  /** Bytes of content, as a string of digits. */
  size?: string
}

/**
 * Whose operation it is: the access token it began with, then the same
 * account's next one as the app replaces it. See `GoogleDriveClient.tokenFor`.
 */
export interface DrivePin {
  /** The token of the moment the operation was started. Rejects when there was none. */
  readonly first: Promise<string>
  /**
   * The one after that, where {@link first} answers a question that the app had
   * been asked before that moment, and so can be about the user before.
   */
  readonly next?: Promise<string>
  /** The token its last request went out with. Not set until it is certain whose the operation is. */
  token?: string
  /** Who the app said was signed in at that moment, where it says. */
  readonly account?: Promise<string | null>
}

interface DriveChange {
  fileId?: string
  removed?: boolean
  file?: { id?: string; name?: string; trashed?: boolean; version?: string }
}

/** Versions count per file, so two files with one name can both be at version 1. */
function versionOf(fileId: string, version: string): string {
  return `${fileId}\u0000${version}`
}

/** A query string. `URLSearchParams` is no help: before React Native 0.80 half of it throws. */
function queryOf(params: Record<string, string | undefined>): string {
  return Object.entries(params)
    .flatMap(([name, value]) => (value == null ? [] : [`${name}=${encodeURIComponent(value)}`]))
    .join('&')
}

function anotherAccount(): CloudSyncError {
  return cancelled(
    'googleDrive', 'Another Google account signed in while this was under way, so the rest of it was not sent.'
  )
}

/** Whether a sign-in library gave up on a question because somebody asked it the next one. */
function isReplaced(e: unknown): boolean {
  return (e as { code?: unknown } | null)?.code === REPLACED
}

/** What a failure of the app's `getAccessToken` is passed on as. */
function noToken(e: unknown): CloudSyncError {
  if (isCloudSyncError(e)) return normalizeError(e, 'googleDrive')
  let code: ErrorCode = ErrorCode.NOT_SIGNED_IN
  let why = 'Connect a Google account first.'
  if (isNetworkFailure(e)) {
    code = ErrorCode.NETWORK_UNAVAILABLE
    why = 'The network is missing.'
  }
  else if (isReplaced(e)) {
    code = ErrorCode.ACCOUNT_UNDETERMINED
    why = 'The sign-in library was busy with other questions.'
  }
  return new CloudSyncError(
    code, `[RNCloudSync] The app could not get a Google access token. ${why}`, { provider: 'googleDrive', cause: e }
  )
}

/** The size of the whole file from a `Content-Range` such as `bytes 0-99/1234`, if it says. */
function fullSize(contentRange: string | null | undefined): number | null {
  const size = /\/(\d+)$/.exec(contentRange ?? '')?.[1]
  return size == null ? null : Number(size)
}

/** The `fields` mask every listing uses, so a read also learns modification time. */
const FILE_FIELDS = 'id,name,modifiedTime,version,size'

/**
 * The next offset a resumable session expects, from a 308's `Range` header
 * ("bytes=0-8388607" -> 8388608). Without one Drive has nothing so far.
 */
function parsePersistedRange(range: string | null): number {
  const match = /^(?:bytes=)?0-(\d+)$/.exec(range ?? '')
  return match ? Number(match[1]) + 1 : 0
}

/**
 * `Retry-After` in milliseconds, or undefined when absent or not a number of
 * seconds. Checked for absence first: `Number(null)` is 0, which would tell
 * the backoff "retry immediately" whenever Drive simply sent no header.
 */
function retryAfterMs(res: Response): number | undefined {
  const header = res.headers.get('Retry-After')
  if (header == null || header.trim() === '') return undefined
  const seconds = Number(header)
  return Number.isFinite(seconds) ? clampRetryAfterMs(seconds * 1000) : undefined
}

/**
 * The only origins the bearer token is ever sent to.
 *
 * Every Drive endpoint lives on `www.googleapis.com`. The one URL this client
 * does not build itself - the resumable-session URI - comes from a `Location`
 * header or, across restarts, from the host's `sessionStore`. Neither is a
 * place to take a destination for an OAuth token on trust: a tampered store
 * entry or a misbehaving proxy would otherwise receive `Authorization: Bearer`
 * for the user's Drive. Upload sessions are allowed on any single-label
 * `*.googleapis.com` host, but only under `/upload/`.
 */
const DRIVE_API_PREFIX = 'https://www.googleapis.com/'
const DRIVE_UPLOAD_URL = /^https:\/\/[a-z0-9-]+\.googleapis\.com\/upload\//

function isTrustedDriveUrl(url: string): boolean {
  return url.startsWith(DRIVE_API_PREFIX) || DRIVE_UPLOAD_URL.test(url)
}

/** How far a resumable upload is. */
interface UploadStatus {
  /** How many bytes Drive has. */
  offset: number
  /**
   * The file they have become, as far as Drive describes it. Only a 200 or 201
   * says that there is one: Drive may have every byte and still answer 308.
   */
  file?: Partial<DriveFile>
}

async function readUploadStatus(res: Response, total: number): Promise<UploadStatus> {
  if (res.status === 308) return { offset: parsePersistedRange(res.headers.get('Range')) }
  return { offset: total, file: await readJsonIfAny<Partial<DriveFile>>(res) ?? {} }
}

/**
 * The content of a response, in the form it can be had without converting it.
 *
 * React Native's own `fetch` keeps it on the native side and gives it out in
 * base64. Its `arrayBuffer()` decodes that in JavaScript, and before 0.72 it
 * only throws. The blob it has is asked instead.
 */
async function readContent(res: Response): Promise<FilePiece> {
  if ((res as { _bodyBlob?: unknown })._bodyBlob == null) return new Uint8Array(await res.arrayBuffer())
  const blob = await res.blob() as Blob & { close?: () => void }
  try {
    const url = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result as string)
      reader.onerror = () => reject(reader.error ?? new Error('The downloaded data could not be read.'))
      reader.readAsDataURL(blob)
    })
    // `data:application/octet-stream;base64,...`
    return url.slice(url.indexOf(',') + 1)
  }
  finally {
    // Its bytes are freed with it, and that is up to the garbage collector otherwise.
    blob.close?.()
  }
}

async function readJson<T>(res: Response): Promise<T> {
  try {
    return (await res.json()) as T
  }
  catch (e) {
    if (!(e instanceof SyntaxError)) throw e
    throw new CloudSyncError(
      ErrorCode.UNKNOWN,
      '[RNCloudSync] Google Drive returned a response that is not JSON.',
      { provider: 'googleDrive', cause: e }
    )
  }
}

/** For a write that has already succeeded: a missing or odd body does not undo it. */
async function readJsonIfAny<T>(res: Response): Promise<T | null> {
  return (await res.json().catch(() => null)) as T | null
}

const readNothing = (): Promise<void> => Promise.resolve()

const HASH_START = 0x811c9dc5
const HASH_PRIME = 0x01000193

/**
 * A fingerprint of a file, continued from `hash` with the bytes that begin at
 * `position` in it. Tells versions of a file apart; not a security measure.
 *
 * FNV-1a, of four bytes at a time from each multiple of four on: byte by byte
 * it holds up the JavaScript thread for four times as long. A chunk begins and
 * ends at such a multiple, or with the file, so its size makes no difference.
 */
function continueHash(hash: number, bytes: Uint8Array, position: number): number {
  let h = hash
  const before = Math.min(-position & 3, bytes.length)
  const words = (bytes.length - before) >> 2
  const after = before + 4 * words
  for (let i = 0; i < before; i += 1) h = Math.imul(h ^ bytes[i], HASH_PRIME)
  const start = bytes.byteOffset + before
  const view = start % 4 === 0
    ? new Int32Array(bytes.buffer, start, words)
    // A copy: these four bytes do not stand together in the memory.
    : new Int32Array(new Uint8Array(bytes.subarray(before, after)).buffer)
  for (let i = 0; i < words; i += 1) {
    h = Math.imul(h ^ view[i], HASH_PRIME)
    // The product takes nothing from the upper bits of a word to the lower ones.
    h = (h << 13) | (h >>> 19)
  }
  for (let i = after; i < bytes.length; i += 1) h = Math.imul(h ^ bytes[i], HASH_PRIME)
  return h >>> 0
}

/** A path segment for a server-issued file id. */
function idPath(id: string): string {
  return encodeURIComponent(id)
}

/**
 * A multipart boundary that does not occur in `value`.
 *
 * A boundary that does appear in the content ends the part early: whatever
 * follows it is parsed as another part, so a value containing
 * `--<boundary>` would be truncated (or reshaped) on the way to Drive.
 * `Math.random` is predictable enough that a crafted value can aim for it, so
 * the boundary comes from `crypto.getRandomValues` where available and is
 * checked against the content either way.
 */
function multipartBoundary(value: string): string {
  for (;;) {
    const boundary = `rncs-${randomToken()}`
    if (!value.includes(boundary)) return boundary
  }
}

function randomToken(): string {
  const cryptoImpl = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto
  if (typeof cryptoImpl?.getRandomValues === 'function') {
    const bytes = cryptoImpl.getRandomValues(new Uint8Array(16))
    let out = ''
    for (const b of bytes) out += b.toString(16).padStart(2, '0')
    return out
  }
  let out = ''
  for (let i = 0; i < 4; i += 1) out += Math.random().toString(36).slice(2)
  return out
}

/** Names per listing query. */
const NAMES_PER_QUERY = 50
/**
 * Characters of them as they stand in the URL, which a server takes up to a
 * length only: one of another alphabet is six there, so 50 long keys are too many.
 */
const MAX_NAMES_LENGTH = 6000

/**
 * Escapes a value for a single-quoted Drive query literal. Backslash FIRST, so
 * it doesn't double-escape the backslash the quote-escaping just added.
 */
function escapeQueryLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, '\\\'')
}

/** Splits names into those that fit into one query each. */
function namesPerQuery(names: string[]): string[][] {
  const queries: string[][] = []
  let length = 0
  for (const name of names) {
    const added = encodeURIComponent(`name='${escapeQueryLiteral(name)}' or `).length
    const last: string[] | undefined = queries[queries.length - 1]
    if (last != null && last.length < NAMES_PER_QUERY && length + added <= MAX_NAMES_LENGTH) {
      last.push(name)
      length += added
    }
    else {
      queries.push([name])
      length = added
    }
  }
  return queries
}

/** The token of the next page. Refused when it had been given before, or the listing would never end. */
function nextPage(token: string | undefined, seen: Set<string>): string | undefined {
  if (token == null) return undefined
  if (seen.has(token))
    throw new CloudSyncError(
      ErrorCode.UNKNOWN,
      '[RNCloudSync] Google Drive named a page of a listing as the next one that had been read already.',
      { provider: 'googleDrive' }
    )
  seen.add(token)
  return token
}

/** Files of one name, the one that reads settle on first. */
function newestFirst(files: DriveFile[]): DriveFile[] {
  const timeOf = ({ modifiedTime }: DriveFile): number => (modifiedTime == null ? 0 : Date.parse(modifiedTime))
  // Same timestamp: id is stable and unique, so this still agrees across
  // devices rather than depending on response order.
  return [...files].sort((a, b) => timeOf(b) - timeOf(a) || (a.id < b.id ? -1 : 1))
}

/** 403 reasons that pass with time, unlike a missing permission or a full Drive. */
const RATE_LIMIT_REASONS = new Set(['userRateLimitExceeded', 'rateLimitExceeded', 'dailyLimitExceeded'])

/** A `reason` as Drive spells them. Anything else in that place is not passed on. */
const REASON_SHAPE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/

/** The size Drive lists for a file, or undefined when it lists none that makes sense. */
function listedSize(file: Pick<DriveFile, 'size'>): number | undefined {
  if (typeof file.size !== 'string' || !/^\d{1,15}$/.test(file.size)) return undefined
  return Number(file.size)
}

/** A name with half of a surrogate pair in it cannot be put into a URL, nor stored as it is. */
function assertNames(names: readonly string[]): void {
  for (const name of names)
    if (typeof name !== 'string' || name === '' || !isWellFormed(name))
      throw new CloudSyncError(
        ErrorCode.INVALID_KEY,
        `[RNCloudSync] Invalid key ${JSON.stringify(name)}: a Google Drive file name must be a non-empty string `
        + 'without half of a surrogate pair.',
        { provider: 'googleDrive' }
      )
}

function tooLarge(name: string, size: number, limit: number): CloudSyncError {
  return new CloudSyncError(
    ErrorCode.PAYLOAD_TOO_LARGE,
    `[RNCloudSync] '${name}' is ${size} bytes on Google Drive, above the ${limit} bytes a value is read into `
    + 'memory for. Fetch it with googleDriveFiles.fetch, or raise maxValueBytes.',
    { provider: 'googleDrive', limitBytes: limit, actualBytes: size }
  )
}

function addTo(byName: Map<string, DriveFile[]>, file: DriveFile): void {
  const group = byName.get(file.name)
  if (group == null) byName.set(file.name, [file])
  else group.push(file)
}

/** Whether Drive had taken no more of an upload, though it did not refuse it. */
function isStalled(e: unknown): boolean {
  return isCloudSyncError(e) && e.serverErrorCode === STALLED
}

/** True for the 404 the client tags when a file id no longer resolves. */
function isNotFound(e: unknown): boolean {
  return e instanceof CloudSyncError && e.serverErrorCode === 'NOT_FOUND'
}

export class GoogleDriveClient {
  private readonly config: GoogleDriveConfig
  /**
   * name -> fileId, and when a listing last said so. See {@link FOUND_FILE_TTL_MS}.
   *
   * Drive has no "get by name" endpoint, so every read would otherwise cost a
   * list query. react-native-cloud-storage's Drive backend does exactly that and
   * additionally lists the *whole* drive before filtering client-side, which its
   * users measured in minutes (kuatsu#49) and which can loop forever (kuatsu#39).
   * A scoped `q=` query plus this cache keeps a read to one request, usually zero.
   */
  private readonly idCache = new Map<string, { id: string; at: number }>()
  /**
   * name -> the metadata the last listing reported.
   *
   * Kept beside the id cache so `getItemWithMeta` does not need a second round
   * trip to learn a modification time the `q=` query already returned.
   */
  private readonly metaCache = new Map<string, FileMeta>()
  private readonly limitMs: number
  private readonly chunkBytes: number
  private readonly maxValueBytes: number
  /**
   * The token the two memos above were filled with. Another one may be another
   * account's, so they are emptied when it changes. See {@link requireToken}.
   */
  private memoToken: string | null = null
  /** Settles when the last write queued for a name has finished. See {@link inOrder}. */
  private readonly writes = new Map<string, Promise<void>>()
  /**
   * Runs the requests that change something, whoever asks for them: batches,
   * and any number of calls for single keys that an app makes at once.
   */
  private readonly aFewAtOnce = createLimiter(WRITE_CONCURRENCY)
  /**
   * id -> name of every file seen. Unlike {@link idCache} it outlives a change
   * to the file: a deletion elsewhere is reported by id alone.
   */
  private readonly nameById = new Map<string, string>()
  /** name -> the file and version this client's own last write produced, so polling does not report it back. */
  private readonly ownVersions = new Map<string, string>()
  /** Ids of files this client deleted, for the same reason. */
  private readonly ownDeletes = new Set<string>()
  /** access token -> whose it is, as Drive answered. A token never changes accounts. */
  private readonly accounts = new Map<string, Promise<string | null>>()
  /**
   * The token `onAuthExpired` was last called about. `dead` since `at` when
   * Drive said it is not valid, as opposed to lacking permission for one thing.
   * See {@link handleAuthExpired} and {@link hasToken}.
   */
  private refused: { token: string; dead: boolean; at: number } | null = null

  constructor(config: GoogleDriveConfig) {
    this.config = config
    const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.limitMs = timeoutMs > 0 ? timeoutMs : Infinity
    this.chunkBytes = config.chunkBytes ?? DEFAULT_CHUNK_BYTES
    this.maxValueBytes = config.maxValueBytes ?? DEFAULT_MAX_VALUE_BYTES
  }

  /**
   * Called as a plain function, never as a method of this client: a browser's
   * `fetch` refuses any receiver but its own window ("Illegal invocation").
   */
  private callFetch(url: string, init: RequestInit): Promise<Response> {
    const impl = this.config.fetchImpl ?? globalThis.fetch
    return impl(url, init)
  }

  /** The question to the app for its token that has not been answered yet. */
  private asking: Promise<string | null> | null = null

  /**
   * The app's token. Whoever needs it while the app is being asked gets the same
   * answer: a sign-in library may not take a second question meanwhile. Google's
   * on Android gives up on the first then, so of a burst of reads all but the
   * last would fail.
   *
   * The answer to a question that was asked before a switch is the last user's,
   * so what begins while one is open does not rely on it, see {@link begin}.
   */
  private askToken(): Promise<string | null> {
    if (this.asking != null) return this.asking
    let answer: Promise<string | null> | string | null
    try {
      answer = this.config.getAccessToken()
    }
    catch (e) {
      return Promise.reject(noToken(e))
    }
    // Answered at once: there is nothing to wait for together.
    if (answer == null || typeof answer === 'string') return Promise.resolve(answer)

    const asking = withTimeout(this.tokenFrom(answer), this.limitMs, 'googleDrive')
    this.asking = asking
    const answered = (): void => {
      if (this.asking === asking) this.asking = null
    }
    asking.then(answered, answered)
    return asking
  }

  /** What the app answers in the end, starting from its first `answer`. */
  private async tokenFrom(answer: Promise<string | null> | string | null): Promise<string | null> {
    for (let tries = 1; ; tries += 1)
      try {
        return await (tries === 1 ? answer : this.config.getAccessToken())
      }
      catch (e) {
        // The app asked the library itself, for its own purposes, and took the
        // place of this question. Not at once, or this one does the same to it.
        if (isReplaced(e) && tries < REPLACED_TRIES) {
          await new Promise(resolve => setTimeout(resolve, REPLACED_WAIT_MS))
          continue
        }
        throw noToken(e)
      }
  }

  private async requireToken(): Promise<string> {
    const token = await this.askToken()
    if (!token)
      throw new CloudSyncError(
        ErrorCode.NOT_SIGNED_IN,
        '[RNCloudSync] No Google Drive access token. Connect a Google account first.',
        { provider: 'googleDrive' }
      )

    if (token !== this.memoToken) {
      // The file ids, sizes and times memoised so far were found with the token
      // before, which may have been another account's. Nothing here is told of
      // an account switch, so they go with the token. That costs a listing an
      // hour; keeping them would lend this account the other one's.
      this.idCache.clear()
      this.metaCache.clear()
      this.memoToken = token
    }
    return token
  }

  /**
   * Starts an operation: notes whose it is. Every public call does, as it is
   * called, and passes the result to each request it makes.
   *
   * The key-value calls take one as their last argument, for a caller whose
   * operation began earlier than the call. The app is asked for its token
   * before this returns.
   */
  begin(): DrivePin {
    const isShared = this.asking != null
    const account = this.config.getAccountId == null ? undefined : this.askApp()
    const first = this.requireToken()
    // At once: whoever both answers are about was there in between, but only if
    // there was no time for somebody to sign in and out again.
    const next = isShared ? first.then(() => this.requireToken()) : undefined
    // Looked at by the operation's first request. Until then nobody listens,
    // which is not the same as nobody ever will.
    for (const answer of [account, first, next]) answer?.catch(() => undefined)
    return { account, first, next }
  }

  /** The token an operation began with, once it is certain that it is not the user's before. */
  private async startOf(pin: DrivePin): Promise<string> {
    const first = await pin.first
    const start = pin.next == null ? first : await this.follow(first, await pin.next, pin.account)
    pin.token ??= start
    return start
  }

  /**
   * The token for an operation's next request: the app's current one, as long
   * as it is still the account the operation was started for.
   *
   * Access tokens are replaced every hour or so, and a long batch or upload
   * goes on under the next one. Another account's token is something else: the
   * rest of the operation sent with it would put one user's data into the
   * other's Drive. Which of the two it is, is asked of the app where it tells
   * and of Drive otherwise, once per token.
   */
  private async tokenFor(pin: DrivePin): Promise<string> {
    const [last, now] = await Promise.all([pin.token ?? this.startOf(pin), this.requireToken()])
    pin.token = await this.follow(last, now, pin.account)
    return pin.token
  }

  /** The token to go on with after `last`, where the app's is `now`. `account` is whose `last` was, if the app says. */
  private async follow(last: string, now: string, account?: Promise<string | null>): Promise<string> {
    for (let round = 1; now !== last; round += 1) {
      const [was, is] = await Promise.all([
        (account ?? this.askDrive(last)).catch(() => null),
        (this.config.getAccountId == null ? this.askDrive(now) : this.askApp()).catch(() => null),
      ])
      if (was == null || is == null)
        throw new CloudSyncError(
          ErrorCode.ACCOUNT_UNDETERMINED,
          '[RNCloudSync] The Google access token changed while this was under way, and it could not be '
          + 'told whether the new one is the same account\'s. The rest of it was not sent.',
          { provider: 'googleDrive' }
        )
      if (was !== is) throw anotherAccount()
      // Drive names the token's owner. The app names whoever is there now, which
      // can be somebody else than when it gave the token, so that is asked again.
      // Once: there are apps that give another token each time.
      if (this.config.getAccountId == null || round === 2) break
      last = now
      now = await this.requireToken()
    }
    return now
  }

  /**
   * Whether an operation may use the memos, to read or to add: only while its
   * token is the one they were filled with. Not before {@link startOf} is done.
   */
  private memoises(pin: DrivePin): boolean {
    return pin.token != null && pin.token === this.memoToken
  }

  /** The memoised id of a name, for an operation the memos are for. */
  private knownId(pin: DrivePin, name: string): string | null {
    const found = this.memoises(pin) ? this.idCache.get(name) : undefined
    return found != null && isRecent(found.at, FOUND_FILE_TTL_MS) ? found.id : null
  }

  /** The size its last listing gave, in the same way. */
  private knownSize(pin: DrivePin, name: string): number | undefined {
    return this.memoises(pin) ? this.metaCache.get(name)?.size : undefined
  }

  /** Who is signed in, as the app says. */
  private async askApp(): Promise<string | null> {
    const id: unknown = await callApp(() => this.config.getAccountId!(), this.limitMs, 'googleDrive')
    return typeof id === 'string' && id !== '' ? id : null
  }

  /**
   * Whose `token` is, as Drive says: its opaque `permissionId`. One small
   * request per token, sent with that very token. Null when Drive does not say,
   * and a rejection when it could not be asked. Neither is remembered.
   */
  private askDrive(token: string): Promise<string | null> {
    const known = this.accounts.get(token)
    if (known != null) return known

    const id: Promise<string | null> = this.send(
      token,
      `${ABOUT_URL}?fields=user(permissionId)`,
      { method: 'GET' },
      readJson<{ user?: { permissionId?: string } }>
    ).then(
      (json) => {
        const answer = json.user?.permissionId
        return typeof answer === 'string' && answer !== '' ? answer : null
      },
      (e) => {
        if (isRetryable(e)) throw e
        return null
      }
    )
    // Ask again next time rather than remembering a failure.
    const forget = (): void => {
      if (this.accounts.get(token) === id) this.accounts.delete(token)
    }
    id.then(answer => answer ?? forget(), forget)
    this.accounts.set(token, id)
    if (this.accounts.size > MAX_KNOWN_TOKENS) this.accounts.delete(this.accounts.keys().next().value!)
    return id
  }

  /**
   * One request of the operation `pin` stands for, with the token its account
   * has by now. See {@link tokenFor}.
   *
   * `extraOkStatuses` is for the resumable-upload protocol, where 308 ("Resume
   * Incomplete") is an expected, successful outcome rather than an error - the
   * caller inspects the response itself rather than getting a thrown rejection.
   *
   * `read` turns the response into the result, within the same timeout: headers
   * arriving say nothing about the body following them.
   */
  private async request<T>(
    pin: DrivePin,
    url: string,
    init: RequestInit,
    read: (res: Response) => Promise<T>,
    extraOkStatuses: number[] = [],
    signal?: AbortLike
  ): Promise<T> {
    // Checked before the token is even fetched, so it can never be attached to
    // a request bound anywhere else.
    if (!isTrustedDriveUrl(url))
      throw new CloudSyncError(
        ErrorCode.UNKNOWN,
        '[RNCloudSync] Refusing to send Google Drive credentials to a URL outside googleapis.com.',
        { provider: 'googleDrive', serverErrorCode: 'UNTRUSTED_URL' }
      )

    return await this.send(await this.tokenFor(pin), url, init, read, extraOkStatuses, signal)
  }

  /** The request itself, with exactly this token. `url` is one of Drive's. */
  private async send<T>(
    token: string,
    url: string,
    init: RequestInit,
    read: (res: Response) => Promise<T>,
    extraOkStatuses: number[] = [],
    signal?: AbortLike
  ): Promise<T> {
    const headers = new Headers(init.headers)
    headers.set('Authorization', `Bearer ${token}`)

    let res: Response
    let reason: string | undefined
    try {
      const outcome = await abortableRequest(
        async (abort) => {
          const response = await this.callFetch(url, { ...init, headers, ...abort })
          if (response.ok || extraOkStatuses.includes(response.status))
            return { ok: true as const, value: await read(response) }
          return {
            ok: false as const,
            response,
            reason: response.status === 403 ? await this.driveErrorReason(response) : undefined,
          }
        },
        this.limitMs,
        'googleDrive',
        signal
      )
      if (outcome.ok) {
        this.accepted(token)
        return outcome.value
      }
      res = outcome.response
      reason = outcome.reason
    }
    catch (e) {
      // A timeout or a cancel is already classified; re-wrapping it as a
      // network failure would throw the distinction away.
      if (e instanceof CloudSyncError) throw e
      throw new CloudSyncError(
        ErrorCode.NETWORK_UNAVAILABLE,
        '[RNCloudSync] Google Drive request failed to reach the server.',
        // A copy without the token: some implementations hang the request on the error.
        { provider: 'googleDrive', cause: withoutSecrets(e, [token]) }
      )
    }

    if (res.status === 401) {
      await this.handleAuthExpired(token, true)
      throw new CloudSyncError(
        ErrorCode.AUTH_EXPIRED,
        '[RNCloudSync] Google Drive returned HTTP 401; the access token is not valid.',
        { provider: 'googleDrive' }
      )
    }
    if (res.status === 403) {
      // Drive answers 403 for conditions that have nothing to do with one
      // another, told apart only by `error.errors[0].reason` in the body - never
      // by a different status code. Quota-exceeded in particular is NOT the 507
      // a WebDAV-flavoured API might use; Drive documents it as 403
      // `storageQuotaExceeded`, so treating it as an auth failure (and wrongly
      // prompting reconnect) is the wrong default.
      if (reason === 'storageQuotaExceeded')
        throw new CloudSyncError(
          ErrorCode.QUOTA_EXCEEDED,
          '[RNCloudSync] Google Drive storage quota exceeded.',
          { provider: 'googleDrive' }
        )
      if (reason != null && RATE_LIMIT_REASONS.has(reason))
        throw new CloudSyncError(
          ErrorCode.RATE_LIMITED,
          '[RNCloudSync] Google Drive rate limited the request.',
          { provider: 'googleDrive', retryAfterMs: retryAfterMs(res) }
        )
      if (reason === 'domainPolicy')
        throw new CloudSyncError(
          ErrorCode.ACCOUNT_RESTRICTED,
          '[RNCloudSync] The administrator of this Google account does not let the app use Drive.',
          { provider: 'googleDrive', serverErrorCode: reason }
        )
      if (reason === 'accessNotConfigured')
        throw new CloudSyncError(
          ErrorCode.CONTAINER_MISCONFIGURED,
          '[RNCloudSync] The Google Drive API is not enabled for the Google Cloud project of this app.',
          { provider: 'googleDrive', serverErrorCode: reason }
        )

      // The token lacks the scope, or Drive does not say what is wrong: a new
      // consent is the one thing that may help, so the app is asked for it.
      if (reason == null || reason === 'insufficientPermissions') {
        await this.handleAuthExpired(token, false)
        throw new CloudSyncError(
          ErrorCode.AUTH_EXPIRED,
          '[RNCloudSync] Google Drive returned HTTP 403; the access token is not valid or lacks permission.',
          { provider: 'googleDrive', serverErrorCode: reason }
        )
      }

      // About this one file or request, not about the sign-in: a download Drive
      // will not serve, a file the app may not touch. Signing in again changes
      // nothing, and asking for it at every such answer would never end.
      throw new CloudSyncError(
        ErrorCode.UNKNOWN,
        `[RNCloudSync] Google Drive refused the request: ${reason}.`,
        { provider: 'googleDrive', serverErrorCode: reason }
      )
    }
    if (res.status === 429)
      // The request-frequency case, distinct from the per-user 403 variants
      // above - this one really is a plain 429, no reason string to parse.
      throw new CloudSyncError(
        ErrorCode.RATE_LIMITED,
        '[RNCloudSync] Google Drive rate limited the request.',
        {
          provider: 'googleDrive',
          retryAfterMs: retryAfterMs(res),
        }
      )

    if (res.status === 408 || res.status === 500 || res.status === 502 || res.status === 503 || res.status === 504)
      // Google documents every one of these as transient ("backend error") and
      // asks clients to back off and retry - for a resumable upload, to query
      // the offset and resume. Reporting them as a permanent UNKNOWN made the
      // outbox drop writes and the chunk retry give up on a passing hiccup.
      throw new CloudSyncError(
        ErrorCode.RATE_LIMITED,
        `[RNCloudSync] Google Drive returned HTTP ${res.status}; retry later.`,
        {
          provider: 'googleDrive',
          serverErrorCode: `HTTP_${res.status}`,
          retryAfterMs: retryAfterMs(res),
        }
      )

    // Tagged so callers can tell "this file id is gone" from a generic failure.
    // Without the tag a stale memoised id was indistinguishable from a real
    // error, so it could never be recovered from.
    if (res.status === 404)
      throw new CloudSyncError(
        ErrorCode.UNKNOWN,
        '[RNCloudSync] Google Drive has no file with that id.',
        { provider: 'googleDrive', serverErrorCode: 'NOT_FOUND' }
      )

    throw new CloudSyncError(
      ErrorCode.UNKNOWN,
      `[RNCloudSync] Google Drive returned HTTP ${res.status}.`,
      { provider: 'googleDrive', serverErrorCode: `HTTP_${res.status}` }
    )
  }

  /**
   * Tells the app that Drive refused `token`, once per token.
   *
   * One expired token comes back refused many times: the store looks the
   * account up alongside each operation, several requests are on their way
   * together, and a flush tries again on a timer for as long as writes are
   * queued. A sign-in prompt for each of those would never go away. The app
   * hears about the same token again only after another one has worked.
   *
   * `dead` is a 401: the token itself is not valid, so until the app has
   * another one there is nobody signed in. See {@link hasToken}.
   */
  private async handleAuthExpired(token: string, dead: boolean): Promise<void> {
    // An answer that took its time: the app has another token by now, or none.
    // Whoever is signed in was not refused, and a prompt would ask them to sign
    // in again for somebody else's token.
    if (!(await this.isCurrent(token))) return
    const last = this.refused
    if (last?.token === token) {
      if (dead) {
        last.dead = true
        last.at = Date.now()
      }
      return
    }
    this.refused = { token, dead, at: Date.now() }
    try {
      await callApp(() => this.config.onAuthExpired?.(), this.limitMs, 'googleDrive')
    }
    catch (e) {
      // The caller needs to hear that auth expired, not that the prompt failed.
      // One that is still open has not failed.
      if (!isTimeout(e)) console.error('[RNCloudSync] onAuthExpired threw.', e)
    }
  }

  /** Whether `token` is still what the app offers. Yes as well when the app cannot say. */
  private async isCurrent(token: string): Promise<boolean> {
    try {
      return await this.askToken() === token
    }
    catch {
      return true
    }
  }

  /** A request got through with `token`. */
  private accepted(token: string): void {
    const last = this.refused
    if (last == null) return
    // The same one: it is valid after all. Another one: the app has moved on,
    // and is told again should it come back with the refused one.
    if (last.token === token) last.dead = false
    else this.refused = null
  }

  /**
   * Best-effort read of Drive's `error.errors[0].reason` from a failed
   * response body - the only way a 403 status distinguishes an invalid token
   * from quota-exceeded from a rate limit. Returns undefined for a body that
   * is missing, unparseable, or doesn't carry the shape Drive documents,
   * rather than throwing a second error while already handling one.
   */
  private async driveErrorReason(res: Response): Promise<string | undefined> {
    try {
      const json = await res.json() as { error?: { errors?: { reason?: unknown }[] } } | null
      const reason = json?.error?.errors?.[0]?.reason
      // It ends up in an error's message and `serverErrorCode`, so only what looks like one.
      return typeof reason === 'string' && REASON_SHAPE.test(reason) ? reason : undefined
    }
    catch {
      return undefined
    }
  }

  /**
   * Resolves a file name to its id within appDataFolder, or null if absent.
   *
   * Pass `refresh` to bypass the memo after a cached id turned out to be stale.
   */
  private async findFileId(pin: DrivePin, name: string, refresh = false): Promise<string | null> {
    if (!refresh) {
      await this.startOf(pin)
      const cached = this.knownId(pin, name)
      if (cached != null) return cached
    }
    return (await this.findFile(pin, name))?.id ?? null
  }

  /**
   * The files with one name, listed afresh. Names that are looked up at the
   * same time for the same account share a listing: a screen that reads thirty
   * keys, or a loop that saves as many, needs one lookup and not thirty.
   */
  private readonly filesNamed = coalesce<{ pin: DrivePin; name: string }, DriveFile[]>({
    keyOf: ({ name }) => name,
    one: async ({ pin, name }) => (await this.listByName(pin, [name])).get(name) ?? [],
    many: async (items) => {
      const listed = await this.listByName(items[0].pin, items.map(({ name }) => name))
      return items.map(({ name }) => listed.get(name) ?? [])
    },
    limit: READ_CONCURRENCY,
    // Drive answers several at once, so a few go out as they come. With many
    // of them on their way, as when a store writes to another provider first
    // and gets here key by key, the rest share the next one.
    atOnce: READ_CONCURRENCY,
    // The token the listing would go out with, and only once it is certain
    // that it belongs to the user the operation was started for.
    groupOf: ({ pin }) => this.tokenFor(pin),
  })

  /** Lists the name afresh and returns the file it stands for, or null if absent. */
  private async findFile(pin: DrivePin, name: string): Promise<DriveFile | null> {
    this.idCache.delete(name)
    const matches = await this.filesNamed({ pin, name })

    if (matches.length === 0) {
      this.metaCache.delete(name)
      return null
    }

    const file = matches.length === 1 ? matches[0] : this.pickAmongDuplicates(name, matches)
    this.remember(pin, file)
    return file
  }

  /**
   * Chooses between several files that share a name.
   *
   * Deterministically, and that is the whole point: the list order Drive
   * returns is unspecified, so picking the first match lets two devices settle
   * on two different files for the same key and diverge forever, silently.
   * Ordering by modification time - newest first, ties broken by id - gives
   * every device the same answer.
   */
  private pickAmongDuplicates(name: string, matches: DriveFile[]): DriveFile {
    if (this.config.onDuplicateName === 'error')
      throw new CloudSyncError(
        ErrorCode.CONFLICT,
        `[RNCloudSync] Google Drive holds ${matches.length} files named '${name}'. `
        + `Reconcile them, or configure onDuplicateName: 'newest' to always take the `
        + `most recently modified.`,
        { provider: 'googleDrive', serverErrorCode: 'DUPLICATE_NAME' }
      )

    return newestFirst(matches)[0]
  }

  /**
   * Records what a listing told us about a file, ids and metadata together.
   * Only for the account the memos are for: an answer to a request made before
   * the token changed is somebody else's by the time it arrives. `listedAt` is
   * for what is no news about which files there are.
   */
  private remember(pin: DrivePin, file: DriveFile, listedAt = Date.now()): FileMeta {
    this.nameById.set(file.id, file.name)
    const parsed = file.modifiedTime == null ? Number.NaN : Date.parse(file.modifiedTime)
    const meta: FileMeta = {
      modifiedAt: Number.isNaN(parsed) ? undefined : parsed, version: file.version, size: listedSize(file),
    }
    if (this.memoises(pin)) {
      this.idCache.set(file.name, { id: file.id, at: listedAt })
      this.metaCache.set(file.name, meta)
    }
    return meta
  }

  /**
   * A read with the `pin` of its caller, who then sees to it what the answer is
   * worth. Without one it is for the user of this moment, and rejects when
   * somebody else has signed in by the time the answer is there.
   */
  private async reading<T>(pin: DrivePin | undefined, read: (pin: DrivePin) => Promise<T>): Promise<T> {
    if (pin != null) return await read(pin)
    const mine = this.begin()
    const result = await read(mine)
    // Signed out, or no telling at the moment: that is not somebody else.
    const now = await this.requireToken().catch(() => null)
    if (now != null) await this.follow(mine.token ?? now, now, mine.account)
    return result
  }

  async getItem(name: string, pin?: DrivePin): Promise<string | null> {
    assertNames([name])
    return await this.reading(pin, mine => this.readItem(mine, name))
  }

  private async readItem(pin: DrivePin, name: string): Promise<string | null> {
    const id = await this.findFileId(pin, name)
    if (id == null) return null

    try {
      return await this.download(pin, name, id, this.knownSize(pin, name))
    }
    catch (e) {
      if (!isNotFound(e)) throw e
    }

    // The memoised id pointed at a file that is no longer there - another device
    // deleted it. Look the name up again rather than throwing off a stale memo
    // forever, and report a genuine absence as absent.
    const fresh = await this.findFile(pin, name)
    if (fresh == null) return null

    return await this.download(pin, name, fresh.id, listedSize(fresh))
  }

  /**
   * The content of a file, as text. `size` is what a listing said, where one
   * did. A file above {@link GoogleDriveConfig.maxValueBytes} is not fetched:
   * turned away by the listed size before the request, or else by the size the
   * response announces before its body is read.
   */
  private download(pin: DrivePin, name: string, id: string, size?: number): Promise<string> {
    const limit = this.maxValueBytes
    if (size != null && size > limit) return Promise.reject(tooLarge(name, size, limit))
    return this.request(pin, `${FILES_URL}/${idPath(id)}?alt=media`, { method: 'GET' }, (res) => {
      const announced = res.headers?.get('Content-Length')
      const length = announced != null && /^\d{1,15}$/.test(announced) ? Number(announced) : null
      if (length != null && length > limit) throw tooLarge(name, length, limit)
      return res.text()
    })
  }

  /**
   * A read that also reports Drive's own `modifiedTime`.
   *
   * Free: resolving a name to an id is already a listing, and asking that
   * listing for `modifiedTime` costs nothing extra. Surfacing it is what lets
   * {@link resolveByModifiedAt} order copies without the app embedding a
   * timestamp in its payload.
   */
  async getItemWithMeta(name: string, pin?: DrivePin): Promise<ItemWithVersion | null> {
    // Always re-listed. The cached metadata is whatever the last listing saw,
    // which can be arbitrarily old once another device has written - and a
    // stale `modifiedAt` is exactly what makes a modified-time resolver rank
    // a newer copy below an older one. One extra request is the price.
    // The metadata is the listing's own, not whatever the cache holds after the
    // download: a write finishing meanwhile would lend this value its timestamp.
    assertNames([name])
    return await this.reading(pin, mine => this.readItemWithMeta(mine, name))
  }

  private async readItemWithMeta(pin: DrivePin, name: string): Promise<ItemWithVersion | null> {
    for (let attempt = 0; ; attempt += 1) {
      const file = await this.findFile(pin, name)
      if (file == null) return null
      const { size, ...meta } = this.remember(pin, file)
      try {
        return { value: await this.download(pin, name, file.id, size), ...meta }
      }
      catch (e) {
        // Deleted between the two requests, perhaps to be created anew.
        if (!isNotFound(e) || attempt > 0) throw e
      }
    }
  }

  /**
   * Every file carrying one of `names`, with a listing for each
   * {@link namesPerQuery}. Names with no file are absent from the result.
   */
  private async listByName(pin: DrivePin, names: string[]): Promise<Map<string, DriveFile[]>> {
    const byName = new Map<string, DriveFile[]>()
    await mapLimit(namesPerQuery(names), READ_CONCURRENCY, async (batch) => {
      // Escaped, or an apostrophe in a key ends the literal.
      const clause = batch.map(n => `name='${escapeQueryLiteral(n)}'`).join(' or ')
      const wanted = new Set(batch)
      for (const f of await this.listFiles(pin, `(${clause}) and trashed=false`))
        // `name=` is exact server-side, but filter anyway, as `findFileId` does.
        if (wanted.has(f.name)) addTo(byName, f)
    })
    return byName
  }

  /** Every page of one listing. */
  private async listFiles(pin: DrivePin, q: string): Promise<DriveFile[]> {
    const files: DriveFile[] = []
    const seen = new Set<string>()
    let pageToken: string | undefined
    do {
      const query = queryOf({
        spaces: 'appDataFolder',
        q,
        fields: `nextPageToken,files(${FILE_FIELDS})`,
        // The maximum. The default of 100 took ten requests per 1000 keys.
        pageSize: '1000',
        pageToken,
      })
      const json = await this.request(
        pin,
        `${FILES_URL}?${query}`,
        { method: 'GET' },
        readJson<{ files?: DriveFile[]; nextPageToken?: string }>
      )
      for (const file of json.files ?? []) {
        this.nameById.set(file.id, file.name)
        files.push(file)
      }
      pageToken = nextPage(json.nextPageToken, seen)
    } while (pageToken != null)
    return files
  }

  /**
   * Looks up the ids of all names not memoised yet, together. Returns the names
   * found to have no file, so that nobody has to ask for them again one by one.
   */
  private async resolveIds(pin: DrivePin, names: string[]): Promise<Set<string>> {
    await this.startOf(pin)
    const unknown = [...new Set(names)].filter(n => this.knownId(pin, n) == null)
    if (unknown.length < 2) return new Set()
    const listed = await this.listByName(pin, unknown)
    for (const [name, files] of listed)
      // With `onDuplicateName: 'error'` the lookup for that one name raises it.
      if (files.length === 1 || this.config.onDuplicateName !== 'error')
        this.remember(pin, files.length === 1 ? files[0] : this.pickAmongDuplicates(name, files))
    return new Set(unknown.filter(n => !listed.has(n)))
  }

  /**
   * Values of many names. Drive has no batch endpoint for content, so each is
   * its own download, a few at a time - but the lookups collapse into one
   * listing per {@link NAMES_PER_QUERY} names, and ids already known skip it.
   */
  async getItems(names: string[], pin?: DrivePin): Promise<(string | null)[]> {
    assertNames(names)
    return await this.reading(pin, mine => this.readItems(mine, names))
  }

  private async readItems(pin: DrivePin, names: string[]): Promise<(string | null)[]> {
    const wanted = [...new Set(names)]
    const quiet = this.quietAmong(wanted)
    const absent = await this.resolveIds(pin, wanted)
    const values = await readEach(
      wanted,
      async name => (quiet.has(name) && absent.has(name) ? null : await this.readItem(pin, name)),
      'googleDrive'
    )
    const byName = new Map(wanted.map((name, i) => [name, values[i]]))
    return names.map(n => byName.get(n) ?? null)
  }

  /**
   * {@link getItems} with modification times. Always lists afresh, for the
   * reason {@link getItemWithMeta} does. Results line up with `names`; a name
   * with no file is `null`.
   */
  async getItemsWithMeta(names: string[], pin?: DrivePin): Promise<(ItemWithVersion | null)[]> {
    if (names.length === 0) return []
    assertNames(names)
    return await this.reading(pin, mine => this.readItemsWithMeta(mine, names))
  }

  private async readItemsWithMeta(pin: DrivePin, names: string[]): Promise<(ItemWithVersion | null)[]> {
    const wanted = [...new Set(names)]
    const listed = await this.listByName(pin, wanted)

    const items = await readEach(wanted, async (name): Promise<ItemWithVersion | null> => {
      const files = listed.get(name)
      if (files == null) {
        this.idCache.delete(name)
        this.metaCache.delete(name)
        return null
      }

      const file = files.length === 1 ? files[0] : this.pickAmongDuplicates(name, files)
      const { size, ...meta } = this.remember(pin, file)
      try {
        return { value: await this.download(pin, name, file.id, size), ...meta }
      }
      catch (e) {
        // Deleted between the listing and the download: re-resolve this one
        // name the slow way rather than failing the whole batch.
        if (!isNotFound(e)) throw e
        return await this.readItemWithMeta(pin, name)
      }
    }, 'googleDrive')

    const byName = new Map(wanted.map((name, i) => [name, items[i]]))
    return names.map(n => byName.get(n) ?? null)
  }

  /**
   * Storage usage for the whole Google account.
   *
   * Note this is the account's total, not the `appDataFolder`'s share of it -
   * Drive reports no per-folder usage. Still the number a "you are running out
   * of space" prompt needs, because that is the limit a write will actually hit.
   * `limit` is absent for unlimited (Workspace pooled) accounts.
   */
  async getQuota(): Promise<{ usedBytes?: number; totalBytes?: number }> {
    const json = await this.reading(undefined, pin => this.request(
      pin,
      `${ABOUT_URL}?fields=storageQuota`,
      { method: 'GET' },
      readJson<{ storageQuota?: { usage?: string; limit?: string } }>
    ))
    const usage = Number(json.storageQuota?.usage)
    const limit = Number(json.storageQuota?.limit)
    return {
      usedBytes: Number.isFinite(usage) ? usage : undefined,
      totalBytes: Number.isFinite(limit) ? limit : undefined,
    }
  }

  /**
   * Which Google account is signed in, or null when it cannot be told right
   * now: what the app says where it does (see {@link GoogleDriveConfig.getAccountId}),
   * otherwise Drive's opaque `permissionId` for the current token.
   *
   * That is one small request per access token, since a token never changes accounts.
   *
   * With a `pin` it is who was signed in at that moment, see {@link userOf}.
   */
  async getAccountId(pin?: DrivePin): Promise<string | null> {
    if (pin != null) return await this.userOf(pin)
    if (this.config.getAccountId != null) return await this.askApp()
    const token = await this.askToken()
    if (!token) return null
    const id = await this.askDrive(token).catch(() => null)
    // Whose `token` is. With another token offered by now, that may be the
    // user before, and whoever asked would take it for the one signed in.
    return await this.isCurrent(token) ? id : null
  }

  /**
   * Whose an operation is, also when somebody else is signed in by now. Null
   * when nobody can say it any more. As long as Drive cannot be asked, this
   * rejects like any request, and like a cancelled one where the user was just
   * changing: it is nobody's then.
   */
  private async userOf({ account, first, next }: DrivePin): Promise<string | null> {
    // The app was asked at that moment, and has said all it will.
    if (account != null) return await account.catch(() => null)
    const tokens = await Promise.all([first, next ?? first]).catch(() => [])
    const [was, is] = await Promise.all(tokens.map(token => this.askDrive(token)))
    if (was == null || is == null) return null
    if (was !== is) throw anotherAccount()
    return was
  }

  /**
   * What tells the sign-in of an operation from any other: the token it began
   * with. Rejects when there was none, or it may be the one of the user before.
   */
  signInOf(pin: DrivePin): Promise<string> {
    return this.startOf(pin)
  }

  /**
   * Runs writes to one name one after another.
   *
   * Drive happily holds two files with the same name, so two first writes of a
   * key at once each found no file and each created one.
   */
  private async inOrder<T>(name: string, fn: () => Promise<T>): Promise<T> {
    return await this.lineUp(name).take(fn)
  }

  /** Gives a write its place behind those to the same name so far, and ahead of all that come after this. */
  private lineUp(name: string): Turn {
    const before = this.writes.get(name)
    let next!: () => void
    const mine = new Promise<void>((resolve) => {
      next = resolve
    })
    this.writes.set(name, mine)
    const end = (): void => {
      if (this.writes.get(name) === mine) this.writes.delete(name)
      next()
    }
    let isTaken = false
    return {
      take: async (write) => {
        isTaken = true
        try {
          await before
          return await write()
        }
        finally {
          end()
        }
      },
      pass: () => {
        if (!isTaken) void Promise.resolve(before).then(end)
      },
    }
  }

  /** The names no write is under way for. A listing made now cannot tell what one of the others leaves behind. */
  private quietAmong(names: string[]): Set<string> {
    return new Set(names.filter(name => !this.writes.has(name)))
  }

  /**
   * Writes many names, a few at a time, each in its turn. They line up right
   * now. Looking all their files up together takes a request, and what the app
   * asks for in the meantime has to come after this.
   *
   * `prepare` does that lookup and returns what is done to each item. It gets
   * the names whose files can be looked up ahead of their turn.
   */
  private async inOrderEach<T>(
    items: T[],
    nameOf: (item: T) => string,
    prepare: (quiet: Set<string>) => Promise<(item: T) => Promise<void>>
  ): Promise<void> {
    const quiet = this.quietAmong(items.map(nameOf))
    const places = items.map(item => ({ item, turn: this.lineUp(nameOf(item)) }))
    try {
      const write = await prepare(quiet)
      await writeEach(
        places, ({ item }) => nameOf(item), ({ item, turn }) => turn.take(() => write(item)), 'googleDrive'
      )
    }
    finally {
      for (const { turn } of places) turn.pass()
    }
  }

  // Whose write it is, is settled as it is called, not when its turn comes.
  async setItem(name: string, value: string, pin = this.begin()): Promise<void> {
    assertNames([name])
    assertValue(name, value, 'googleDrive')
    await this.inOrder(name, () => this.write(pin, name, value))
  }

  /**
   * Writes many names, a few at a time, with the lookups collapsed as in
   * {@link getItems}. Names that failed are listed in the error's `failures`.
   */
  async setItems(entries: [string, string][], pin = this.begin()): Promise<void> {
    assertNames(entries.map(([name]) => name))
    for (const [name, value] of entries) assertValue(name, value, 'googleDrive')
    await this.inOrderEach(entries, ([name]) => name, async (quiet) => {
      const absent = await this.resolveIds(pin, [...quiet])
      return ([name, value]) => this.write(pin, name, value, absent.has(name))
    })
  }

  /** `absent`: a listing made just now found no such file. */
  private async write(pin: DrivePin, name: string, value: string, absent = false): Promise<void> {
    await this.forgetSession(name)
    // A write that waited for the one before finds the file that one made.
    await this.startOf(pin)
    let id = absent ? this.knownId(pin, name) : await this.findFileId(pin, name)

    // Twice at most: once more if the memoised id was stale and the name has
    // since been given to another file.
    for (let attempt = 0; id != null && attempt < 2; attempt += 1)
      try {
        const url = `${UPLOAD_URL}/${idPath(id)}?uploadType=media&fields=${FILE_FIELDS}`
        const json = await this.aFewAtOnce(() => this.request(
          pin,
          url,
          { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: value },
          readJsonIfAny<Partial<DriveFile>>
        ))
        // The update bumped `modifiedTime`/`version`. Leaving the pre-write
        // metadata cached made the next `getItemWithMeta` report this device's
        // own fresh write with the old timestamp - which is exactly what a
        // modified-time resolver then ranks below an older copy elsewhere.
        if (json?.id != null) this.rememberOwn(pin, { ...json, id: json.id, name })
        else this.metaCache.delete(name)
        return
      }
      catch (e) {
        // Same stale-memo case. Look again, and create the file if it is gone,
        // instead of failing every future write to this key.
        if (!isNotFound(e)) throw e
        id = await this.findFileId(pin, name, true)
      }

    // Multipart create: metadata part pins the file into appDataFolder, second
    // part carries the content.
    const boundary = multipartBoundary(value)
    const metadata = JSON.stringify({ name, parents: ['appDataFolder'] })
    const body
      = `--${boundary}\r\n`
        + `Content-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n`
        + `--${boundary}\r\n`
        + `Content-Type: application/json\r\n\r\n${value}\r\n`
        + `--${boundary}--`

    const json = await this.aFewAtOnce(() => this.request(
      pin,
      `${UPLOAD_URL}?uploadType=multipart&fields=${FILE_FIELDS}`,
      { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body },
      readJsonIfAny<Partial<DriveFile>>
    ))
    // Remember what the create returned so the next read does not have to list.
    if (json?.id != null) this.rememberOwn(pin, { ...json, id: json.id, name })
  }

  private rememberOwn(pin: DrivePin, file: DriveFile): void {
    const found = this.idCache.get(file.name)
    this.remember(pin, file, found?.id === file.id ? found.at : undefined)
    if (file.version != null) this.ownVersions.set(file.name, versionOf(file.id, file.version))
  }

  /**
   * Uses the app's storage for uploads. Never rejects: without it an upload
   * starts from the beginning after a restart, which is no reason to fail one,
   * or a write.
   */
  private async withSessions<T>(
    what: keyof GoogleDriveSessionStore,
    use: (store: GoogleDriveSessionStore) => Promise<T>
  ): Promise<T | null> {
    const store = this.config.sessionStore
    if (store == null) return null
    try {
      return await callApp(() => use(store), this.limitMs, 'googleDrive')
    }
    catch (e) {
      console.error(`[RNCloudSync] sessionStore.${what} failed.`, e)
      return null
    }
  }

  /** Drops a stored upload of this name: it is done, or what it would finish has been replaced or removed since. */
  private async forgetSession(name: string): Promise<void> {
    await this.withSessions('remove', store => store.remove(name))
  }

  private async keepSession(name: string, session: GoogleDriveUploadSession): Promise<void> {
    await this.withSessions('set', store => store.set(name, session))
  }

  /**
   * Uploads `source` as `name`, using Drive's resumable protocol instead of
   * `setItem`'s single-request multipart body.
   *
   * Two things a whole-file `setItem(name, base64OfEverything)` cannot do at
   * a few hundred MB: hold the payload in memory as one JS string, and recover
   * from a dropped connection without starting over. Reading happens in fixed
   * chunks through `source.read`, so peak memory is one chunk rather than the
   * whole file, and a chunk that fails mid-flight is retried - by asking Drive
   * how many bytes it actually has and resuming from there - rather than
   * restarting the transfer.
   *
   * That resumability spans a process restart too, when {@link
   * GoogleDriveConfig.sessionStore} is configured: the session URI is persisted
   * before the first chunk goes out, and a later `uploadFile` for the same name
   * finds it, asks Drive for the real offset, and resumes from there instead of
   * byte 0. Without a `sessionStore`, the session lives only in memory, exactly
   * as before - a process that dies mid-upload loses it, and the next call
   * starts fresh.
   *
   * A source that takes time to open is passed as a function. Its upload then
   * has its place among the writes to the name, and its account, from the call
   * on.
   */
  async uploadFile(
    name: string,
    source: DriveChunkSource | (() => Promise<DriveChunkSource>),
    onProgress?: (bytesTransferred: number, bytesTotal: number) => void,
    signal?: AbortLike
  ): Promise<void> {
    assertNames([name])
    const pin = this.begin()
    await this.inOrder(name, async () => {
      const file = typeof source === 'function' ? await source() : source
      await this.upload(pin, name, file, onProgress, signal)
    })
  }

  private async upload(
    pin: DrivePin,
    name: string,
    file: DriveChunkSource,
    onProgress?: (bytesTransferred: number, bytesTotal: number) => void,
    signal?: AbortLike
  ): Promise<void> {
    throwIfAborted(signal, 'googleDrive')
    let made: Partial<DriveFile>
    try {
      const { session, offset } = await this.resumeOrStartSession(pin, name, file, signal)
      const source = this.fingerprinted(name, file, session)
      made = await this.sendFrom(pin, session.sessionUrl, source, offset, onProgress, signal)
    }
    catch (e) {
      // A deliberate cancel abandons the session - the caller asked to stop,
      // not to resume later. So does Drive taking no more of it, or the next
      // call would come to a stop at the same place. Any other failure (network
      // drop, timeout, the process itself dying) leaves the persisted session
      // in place, since that is precisely what lets the next call resume
      // instead of restarting.
      if (signal?.aborted === true || isStalled(e)) await this.forgetSession(name)
      throw e
    }

    if (made.id != null) this.rememberOwn(pin, { ...made, id: made.id, name })
    // What was memoised about the file it replaced is about the old content.
    else this.metaCache.delete(name)

    await this.forgetSession(name)
    onProgress?.(file.size, file.size)
  }

  /**
   * Sends the file from `offset` on until Drive has made a file of it, and gives
   * what Drive says about that one.
   *
   * It goes on for as long as more and more arrives, also where no chunk gets
   * through whole: after a request that failed Drive is asked how much it has,
   * and the next one begins there.
   */
  private async sendFrom(
    pin: DrivePin,
    sessionUrl: string,
    source: DriveChunkSource,
    offset: number,
    onProgress?: (bytesTransferred: number, bytesTotal: number) => void,
    signal?: AbortLike
  ): Promise<Partial<DriveFile>> {
    const total = source.size
    let at = offset
    let furthest = offset
    let futile = 0
    /** Of the last request. Nothing more is sent before Drive has said what has come of it. */
    let failure: CloudSyncError | null = null
    for (;;) {
      throwIfAborted(signal, 'googleDrive')
      const isAsking = failure != null
      try {
        const status: UploadStatus = isAsking
          ? await this.queryUpload(pin, sessionUrl, total, signal)
          : await this.putChunk(pin, sessionUrl, source, at, signal)
        if (status.file != null) return status.file
        at = status.offset
        failure = null
      }
      catch (e) {
        // A chunk that ran out of time is the most common way a large upload on
        // a slow link fails, and Drive may well have kept part of it.
        if (!isRetryable(e)) throw e
        failure = normalizeError(e, 'googleDrive')
      }
      if (at > furthest) {
        furthest = at
        futile = 0
        onProgress?.(at, total)
        continue
      }
      // The failure it was asked about has been counted.
      if (isAsking && failure == null) continue
      futile += 1
      const error: CloudSyncError = failure ?? new CloudSyncError(
        ErrorCode.UNKNOWN,
        `[RNCloudSync] Google Drive stopped accepting data at byte ${at} of ${total}.`,
        { provider: 'googleDrive', serverErrorCode: STALLED }
      )
      if (futile === MAX_FUTILE_TRIES) throw error
      await this.backOff(error, futile, signal)
    }
  }

  /** Waits after the `nth` failure in a row: as long as Drive says, or longer each time. */
  private async backOff(error: CloudSyncError, nth: number, signal?: AbortLike): Promise<void> {
    const { retryAfterMs: ms = Math.min(FIRST_PAUSE_MS * 2 ** (nth - 1), this.limitMs) } = error
    // Too long to keep the app waiting without a word. It can come back later.
    if (ms > this.limitMs) throw error
    await pause(ms, signal, 'googleDrive')
  }

  /**
   * Repeats what fails for a reason that passes, up to `tries` times in all.
   * Once the signal is aborted nobody waits for the answer any more.
   */
  private async upTo<T>(tries: number, ask: () => Promise<T>, signal?: AbortLike): Promise<T> {
    for (let nth = 1; ; nth += 1) {
      throwIfAborted(signal, 'googleDrive')
      try {
        return await unlessAborted(ask(), signal, 'googleDrive')
      }
      catch (e) {
        if (nth === tries || !isRetryable(e)) throw e
        await this.backOff(normalizeError(e, 'googleDrive'), nth, signal)
      }
    }
  }

  /**
   * Finds an existing session to resume, or starts a new one.
   *
   * A persisted session is trusted only when the file still has the recorded
   * size and still starts with the bytes already sent - resuming a byte-range
   * PUT into a file that has since changed would corrupt it, so a mismatch is
   * treated the same as no session at all.
   * It also has to be this account's: a session URL works on its own, so another
   * account's would put the file into that account's Drive.
   */
  private async resumeOrStartSession(
    pin: DrivePin, name: string, file: DriveChunkSource, signal?: AbortLike
  ): Promise<{ session: GoogleDriveUploadSession; offset: number }> {
    const kept = await this.withSessions('get', store => store.get(name))
    let accountId: string | null = null
    if (this.config.sessionStore != null)
      try {
        accountId = await this.upTo(2, () => this.userOf(pin), signal)
      }
      catch (e) {
        // There is nothing to go on with, and an upload that cannot be taken up
        // again later is better than none.
        if (kept != null || !isRetryable(e)) throw e
      }

    if (
      kept != null
      && accountId != null
      && kept.accountId === accountId
      && kept.size === file.size
      && typeof kept.sessionUrl === 'string'
      && isTrustedDriveUrl(kept.sessionUrl)
      && await this.startsAsRecorded(file, kept, signal)
    ) {
      const offset = await this.offsetOf(pin, kept, signal)
      if (offset != null) return { session: kept, offset }
    }

    const session: GoogleDriveUploadSession = {
      sessionUrl: await this.upTo(2, () => this.startSession(pin, name), signal),
      size: file.size,
      hashedBytes: 0,
      hash: HASH_START,
      ...(accountId == null ? {} : { accountId }),
    }
    await this.keepSession(name, session)
    return { session, offset: 0 }
  }

  /**
   * Where a persisted session goes on, or null when it cannot. Drive may not
   * recognise it any more: they last about a week. Or it is complete, and only
   * the answer to its last chunk got lost. The file it made may have been
   * replaced since, by a version of the same size, so this one is sent anew.
   */
  private async offsetOf(
    pin: DrivePin, { sessionUrl, size, hashedBytes }: GoogleDriveUploadSession, signal?: AbortLike
  ): Promise<number | null> {
    try {
      const { offset, file } = await this.upTo(2, () => this.queryUpload(pin, sessionUrl, size, signal), signal)
      // Drive holding more than was fingerprinted would mean bytes nobody checked.
      return file == null && offset <= hashedBytes ? offset : null
    }
    catch (e) {
      // These are about the session. The rest is about the network or the
      // account: a new session would fare no better, and this one is still good.
      const { code } = normalizeError(e, 'googleDrive')
      if (code === ErrorCode.UNKNOWN || code === ErrorCode.QUOTA_EXCEEDED) return null
      throw e
    }
  }

  private async startSession(pin: DrivePin, name: string): Promise<string> {
    const id = await this.findFileId(pin, name)
    try {
      return await this.startResumableSession(pin, name, id)
    }
    catch (e) {
      // A memoised id for a file another device has since deleted. Look the
      // name up again (and create it if it really is gone) rather than failing
      // every later upload of this name off the stale memo.
      if (id == null || !isNotFound(e)) throw e
      return await this.startResumableSession(pin, name, await this.findFileId(pin, name, true))
    }
  }

  /** Whether the file still begins with the bytes the session was fed. */
  private async startsAsRecorded(
    file: DriveChunkSource, { hashedBytes, hash: recorded }: GoogleDriveUploadSession, signal?: AbortLike
  ): Promise<boolean> {
    if (!Number.isSafeInteger(hashedBytes) || hashedBytes > file.size) return false
    let hash = HASH_START
    for (let position = 0; position < hashedBytes; position += this.chunkBytes) {
      throwIfAborted(signal, 'googleDrive')
      const bytes = await file.read(position, Math.min(this.chunkBytes, hashedBytes - position))
      hash = continueHash(hash, bytes, position)
    }
    return hash === recorded
  }

  /**
   * `file`, recording a fingerprint of every byte read before it is sent - so
   * whatever Drive holds after a crash is covered. Only needed when the session
   * can outlive the process.
   */
  private fingerprinted(
    name: string, file: DriveChunkSource, session: GoogleDriveUploadSession
  ): DriveChunkSource {
    if (this.config.sessionStore == null) return file
    let { hashedBytes, hash } = session
    return {
      size: file.size,
      read: async (start, length) => {
        const bytes = await file.read(start, length)
        // A resend overlaps what is already covered.
        const from = hashedBytes - start
        if (from >= 0 && from < bytes.length) {
          hash = continueHash(hash, bytes.subarray(from), hashedBytes)
          hashedBytes = start + bytes.length
          await this.keepSession(name, { ...session, hashedBytes, hash })
        }
        return bytes
      },
    }
  }

  private async startResumableSession(pin: DrivePin, name: string, existingId: string | null): Promise<string> {
    const path = existingId == null ? '' : `/${idPath(existingId)}`
    const metadata = existingId != null ? {} : { name, parents: ['appDataFolder'] }

    // What is asked for here is what the last chunk is answered with.
    const location = await this.request(pin, `${UPLOAD_URL}${path}?uploadType=resumable&fields=${FILE_FIELDS}`, {
      method: existingId != null ? 'PATCH' : 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify(metadata),
    }, res => Promise.resolve(res.headers.get('Location')))
    if (location == null)
      throw new CloudSyncError(
        ErrorCode.UNKNOWN,
        '[RNCloudSync] Google Drive did not return a resumable session URI.',
        { provider: 'googleDrive' }
      )
    // Persisted and later sent the bearer token, so it has to be a Drive URL.
    if (!isTrustedDriveUrl(location))
      throw new CloudSyncError(
        ErrorCode.UNKNOWN,
        '[RNCloudSync] Google Drive returned a resumable session URI outside googleapis.com.',
        { provider: 'googleDrive', serverErrorCode: 'UNTRUSTED_URL' }
      )

    return location
  }

  private async putChunk(
    pin: DrivePin, sessionUrl: string, source: DriveChunkSource, offset: number, signal?: AbortLike
  ): Promise<UploadStatus> {
    const total = source.size
    // Nothing left to send. Only an empty file is made by a request without a byte.
    if (offset >= total && total > 0) return await this.queryUpload(pin, sessionUrl, total, signal)

    const bytes = await source.read(offset, Math.min(this.chunkBytes, total - offset))
    const range = total === 0 ? 'bytes */0' : `bytes ${offset}-${offset + bytes.length - 1}/${total}`

    // Drive may keep fewer bytes than were sent, or none. The next chunk begins
    // where it says, or there would be a hole in the file, or no file at all.
    return await this.request(pin, sessionUrl, {
      method: 'PUT',
      // React Native on Android sends no body that has no content type.
      headers: { 'Content-Range': range, 'Content-Type': 'application/octet-stream' },
      // TS's DOM lib types BodyInit's BufferSource as Uint8Array<ArrayBuffer>
      // specifically, which a plain Uint8Array read doesn't structurally
      // match even though every fetch implementation accepts it at runtime.
      body: bytes as BodyInit,
    }, res => readUploadStatus(res, total), [308], signal)
  }

  /**
   * Asks Drive how much of an in-flight resumable session it actually has, or
   * discovers the upload was already complete server-side - the completing
   * chunk's own response can be lost the same way any other one can, and this
   * status check gets the same completion response back in that case.
   *
   * Throws (via `request`) when `sessionUrl` is not a session Drive
   * recognises any more - expired, or never valid.
   */
  private async queryUpload(
    pin: DrivePin, sessionUrl: string, total: number, signal?: AbortLike
  ): Promise<UploadStatus> {
    return await this.request(pin, sessionUrl, {
      method: 'PUT',
      headers: { 'Content-Range': `bytes */${total}` },
    }, res => readUploadStatus(res, total), [308], signal)
  }

  /**
   * Downloads `name` into `sink`, in the same fixed-size chunks `uploadFile`
   * writes in - so a restore never holds the whole file in memory either.
   * Resolves `false` when no such file exists, `true` once every chunk has
   * been handed to the sink.
   */
  async downloadFile(
    name: string,
    sink: DriveChunkSink,
    onProgress?: (bytesTransferred: number, bytesTotal: number) => void,
    signal?: AbortLike
  ): Promise<boolean> {
    throwIfAborted(signal, 'googleDrive')
    assertNames([name])
    return await this.reading(undefined, pin => this.fetchFile(pin, name, sink, onProgress, signal))
  }

  private async fetchFile(
    pin: DrivePin,
    name: string,
    sink: DriveChunkSink,
    onProgress?: (bytesTransferred: number, bytesTotal: number) => void,
    signal?: AbortLike
  ): Promise<boolean> {
    const lookUp = (afresh: boolean): Promise<string | null> =>
      this.upTo(2, () => this.findFileId(pin, name, afresh), signal)
    let id = await lookUp(false)
    let revision: { size: number; md5?: string } | null = null
    for (let attempt = 1; id != null; attempt += 1) {
      if (attempt > MAX_DOWNLOAD_ATTEMPTS)
        throw new CloudSyncError(
          ErrorCode.CONFLICT,
          `[RNCloudSync] '${name}' kept changing on Google Drive while it was being downloaded.`,
          { provider: 'googleDrive', serverErrorCode: 'CHANGED_DURING_DOWNLOAD' }
        )
      const fileId: string = id
      const ask = (tries: number): Promise<{ size: number; md5?: string }> =>
        this.upTo(tries, () => this.fileRevision(pin, fileId), signal)
      try {
        // The chunks are separate requests, so a file another device replaces half
        // way through would arrive as the start of one version and the end of
        // another. Checked afterwards, and downloaded again if it happened.
        revision ??= await ask(2)
        const pass = await this.downloadChunks(pin, fileId, revision.size, sink, onProgress, signal)
        // One request returns one version, whole when its size was as expected.
        if (pass === 'whole') return true
        const after = await ask(MAX_FUTILE_TRIES)
        if (pass === 'parts' && after.size === revision.size && after.md5 === revision.md5) return true
        revision = after
      }
      catch (e) {
        // Another device deleted the file, just now or since its id was
        // memoised. Perhaps to save it anew, so the name is looked up again.
        if (!isNotFound(e)) throw e
        id = await lookUp(true)
        revision = null
      }
    }
    return false
  }

  /**
   * One pass over the file. `whole` when it surely got one complete version,
   * `parts` when that has to be checked, `changed` when it is known to be
   * another version by now.
   */
  private async downloadChunks(
    pin: DrivePin,
    id: string,
    total: number,
    sink: DriveChunkSink,
    onProgress?: (bytesTransferred: number, bytesTotal: number) => void,
    signal?: AbortLike
  ): Promise<'whole' | 'parts' | 'changed'> {
    if (total === 0) {
      await sink.write(new Uint8Array(0), true)
      onProgress?.(0, 0)
      return 'parts'
    }

    let offset = 0
    let chunks = 0
    let sizeConfirmed = false
    let rangeBytes = this.chunkBytes
    const nextRange = async (): Promise<{ content: FilePiece; size: number | null } | null> => {
      try {
        return await this.downloadRange(pin, id, offset, Math.min(offset + rangeBytes, total) - 1, signal)
      }
      catch (e) {
        // None of it is kept, so on a connection this slow the same range would
        // run out of time again.
        if (isTimeout(e)) rangeBytes = Math.max(Math.ceil(rangeBytes / 2), Math.min(rangeBytes, MIN_RANGE_BYTES))
        throw e
      }
    }
    while (offset < total) {
      const part = await this.upTo(MAX_FUTILE_TRIES, nextRange, signal)
      // The file got shorter than where this range starts.
      if (part == null) return 'changed'
      const { content, size } = part
      if (size != null && size !== total) return 'changed'
      sizeConfirmed = size != null
      const length = lengthOf(content)
      // An empty body would never advance.
      if (length === 0)
        throw new CloudSyncError(
          ErrorCode.UNKNOWN,
          `[RNCloudSync] Google Drive returned no bytes at offset ${offset} of ${total}.`,
          { provider: 'googleDrive' }
        )
      // More than was asked for: something in between ignored the range and sent
      // the file from its start. Only usable if this is the start.
      if (length > Math.min(rangeBytes, total - offset) && !(offset === 0 && length === total))
        throw new CloudSyncError(
          ErrorCode.UNKNOWN,
          `[RNCloudSync] Google Drive ignored the requested range at offset ${offset} of ${total}.`,
          { provider: 'googleDrive' }
        )
      await sink.write(content, chunks === 0)
      chunks += 1
      offset += length
      onProgress?.(offset, total)
    }

    return chunks === 1 && sizeConfirmed ? 'whole' : 'parts'
  }

  /** One range, or null when the file ends before it starts. */
  private async downloadRange(
    pin: DrivePin, id: string, start: number, end: number, signal?: AbortLike
  ): Promise<{ content: FilePiece; size: number | null } | null> {
    try {
      return await this.request(
        pin,
        `${FILES_URL}/${idPath(id)}?alt=media`,
        { method: 'GET', headers: { Range: `bytes=${start}-${end}` } },
        async res => ({
          content: await readContent(res),
          // `bytes 0-99/1234`: the size of the version these bytes came from.
          size: fullSize(res.headers?.get('Content-Range')),
        }),
        [],
        signal
      )
    }
    catch (e) {
      if (isCloudSyncError(e) && e.serverErrorCode === 'HTTP_416') return null
      throw e
    }
  }

  private async fileRevision(pin: DrivePin, id: string): Promise<{ size: number; md5?: string }> {
    const json = await this.request(
      pin,
      `${FILES_URL}/${idPath(id)}?fields=size,md5Checksum`,
      { method: 'GET' },
      readJson<{ size?: string; md5Checksum?: string }>
    )
    if (json.size == null) return { size: 0, md5: json.md5Checksum }
    const size = Number(json.size)
    // A size that is not a non-negative integer would make the chunk loop
    // either never run - reporting a download that wrote nothing as complete -
    // or compute nonsense ranges.
    if (!Number.isSafeInteger(size) || size < 0)
      throw new CloudSyncError(
        ErrorCode.UNKNOWN,
        '[RNCloudSync] Google Drive reported an invalid file size.',
        { provider: 'googleDrive' }
      )
    return { size, md5: json.md5Checksum }
  }

  /**
   * Deletes every file with that name, not only the one reads settle on: with a
   * duplicate left behind, the next read found an older value where there
   * should have been none.
   */
  async removeItem(name: string, pin = this.begin()): Promise<void> {
    assertNames([name])
    await this.inOrder(name, async () => {
      await this.forgetSession(name)
      await this.deleteFiles(pin, name, await this.filesNamed({ pin, name }))
    })
  }

  /** {@link removeItem} for many names, with one listing per {@link NAMES_PER_QUERY}. */
  async removeItems(names: string[], pin = this.begin()): Promise<void> {
    assertNames(names)
    await this.inOrderEach([...new Set(names)], name => name, async (quiet) => {
      const listed = await this.listByName(pin, [...quiet])
      return async (name) => {
        await this.forgetSession(name)
        const files = quiet.has(name) ? listed.get(name) ?? [] : await this.filesNamed({ pin, name })
        await this.deleteFiles(pin, name, files)
      }
    })
  }

  private async deleteFiles(pin: DrivePin, name: string, files: DriveFile[]): Promise<void> {
    // The newest last. While it is there, a removal that fails half way leaves
    // reads with the value they had, and not with an older one.
    const ids = new Set(newestFirst(files).reverse().map(f => f.id))
    // A file created moments ago may not be listed yet.
    await this.startOf(pin)
    const known = this.knownId(pin, name)
    if (known != null) ids.add(known)
    this.idCache.delete(name)
    this.metaCache.delete(name)
    this.ownVersions.delete(name)

    // Already absent is the desired end state, not a failure.
    for (const id of ids)
      try {
        // Before the request: a poll can see the deletion before its response arrives.
        this.ownDeletes.add(id)
        if (this.ownDeletes.size > MAX_OWN_DELETES)
          this.ownDeletes.delete(this.ownDeletes.values().next().value!)
        await this.aFewAtOnce(() =>
          this.request(pin, `${FILES_URL}/${idPath(id)}`, { method: 'DELETE' }, readNothing))
      }
      catch (e) {
        // Deleted from under us: the end state the caller asked for already holds.
        if (!isNotFound(e)) {
          this.ownDeletes.delete(id)
          throw e
        }
      }
  }

  async getAllKeys(pin?: DrivePin): Promise<string[]> {
    return await this.reading(pin, mine => this.listNames(mine))
  }

  private async listNames(pin: DrivePin): Promise<string[]> {
    const byName = new Map<string, DriveFile[]>()
    for (const file of await this.listFiles(pin, 'trashed=false')) addTo(byName, file)

    // Drive names are not unique. Memoising whichever duplicate happened to be
    // listed last bypassed `pickAmongDuplicates` entirely - the next `getItem`
    // served that arbitrary file from the cache - and the same key came back
    // once per copy.
    for (const [name, files] of byName)
      if (files.length === 1) {
        this.remember(pin, files[0])
      }
      else if (this.config.onDuplicateName !== 'error') {
        this.remember(pin, this.pickAmongDuplicates(name, files))
      }
      else {
        // Leave it uncached so the next read raises the CONFLICT itself.
        this.idCache.delete(name)
        this.metaCache.delete(name)
      }

    return [...byName.keys()]
  }

  /**
   * A cursor marking "everything up to now", for {@link pollChanges}.
   *
   * Drive's change feed is cursor-based rather than time-based, so a watcher
   * has to take a starting cursor before it can ask what changed since.
   */
  async getStartPageToken(pin = this.begin()): Promise<string> {
    const json = await this.request(
      pin,
      // No `spaces` here: `changes.getStartPageToken` takes only the shared
      // drive parameters. The cursor covers every space; `changes.list` is
      // where `spaces=appDataFolder` scopes the feed.
      `${CHANGES_URL}/startPageToken`,
      { method: 'GET' },
      readJson<{ startPageToken?: string }>
    )
    if (json.startPageToken == null)
      throw new CloudSyncError(
        ErrorCode.UNKNOWN,
        '[RNCloudSync] Google Drive did not return a change cursor.',
        { provider: 'googleDrive' }
      )

    return json.startPageToken
  }

  /**
   * What changed in `appDataFolder` since `pageToken`, and the cursor to use
   * next time.
   *
   * This is how a non-Apple platform learns that another device wrote something
   * - CloudKit gets `NSUbiquitousKeyValueStore` notifications and `CKAccountChanged`
   * for free, but Drive has no push channel without a server to receive its
   * webhooks, so the honest equivalent is a cursor the app polls. Cheap: a poll
   * with nothing to report is one request returning an empty list.
   *
   * Deletions are included - `removed` entries and trashed files both surface,
   * because "another device deleted this key" is exactly as important as
   * "another device changed it".
   */
  async pollChanges(
    pageToken: string,
    pin = this.begin()
  ): Promise<{ names: string[]; nextToken: string }> {
    const changes: DriveChange[] = []
    const seen = new Set([pageToken])
    let token = pageToken
    let nextToken: string

    // Every page first, then act on them. A failure half way means the same
    // cursor is asked again, and by then the caches have to be as they were.
    for (;;) {
      const query = queryOf({
        pageToken: token,
        spaces: 'appDataFolder',
        includeRemoved: 'true',
        fields: 'newStartPageToken,nextPageToken,changes(fileId,removed,file(id,name,trashed,version))',
        pageSize: '1000',
      })
      const json = await this.request(pin, `${CHANGES_URL}?${query}`, { method: 'GET' }, readJson<{
        newStartPageToken?: string
        nextPageToken?: string
        changes?: DriveChange[]
      }>)
      for (const change of json.changes ?? []) changes.push(change)

      // `nextPageToken` means more pages of the same batch; `newStartPageToken`
      // means this was the last page and is the cursor for next time.
      const following = nextPage(json.nextPageToken, seen)
      if (following != null) {
        token = following
        continue
      }
      nextToken = json.newStartPageToken ?? token
      break
    }

    // Drive lists a write before it answers it, so one still in flight is waited
    // for. An upload can take hours, and the news is not only about its file.
    const running = changes.flatMap(({ file }) => this.writes.get(file?.name ?? '') ?? [])
    if (running.length > 0)
      await withTimeout(Promise.all(running), OWN_WRITE_WAIT_MS).catch(() => undefined)

    const names = new Set<string>()
    for (const change of changes) {
      const name = this.applyChange(change)
      if (name != null) names.add(name)
    }
    return { names: [...names], nextToken }
  }

  /** Drops what a change made stale. Returns the name to report, or null for this client's own doing. */
  private applyChange(change: DriveChange): string | null {
    const fileId = change.fileId ?? change.file?.id
    // This client's own delete coming back.
    if (fileId != null && this.ownDeletes.has(fileId)) return null

    // Drive omits `file` for a change the caller can no longer see, such as a
    // permanent deletion elsewhere. All there is then is the id.
    const name = change.file?.name ?? (fileId == null ? undefined : this.nameById.get(fileId))
    if (name == null) return null

    if (change.file?.name != null) {
      // This client's own write coming back. Reporting it made every save
      // trigger a reload of what had just been saved.
      const { version, trashed } = change.file
      if (
        fileId != null && version != null && trashed !== true
        && this.ownVersions.get(name) === versionOf(fileId, version)
      )
        return null
    }
    else if (fileId != null) {
      this.nameById.delete(fileId)
      // One of several files with the name went away, not the one in use.
      const found = this.idCache.get(name)
      if (found != null && found.id !== fileId) return name
    }

    // Dropped on every change, not only a removal. A changed file keeps its id
    // but not its cached modification time, and a change to a *different* file
    // under a cached name - another device created a same-named copy - has to go
    // back through the listing or the duplicate resolution never runs and this
    // device keeps reading its old copy forever. One listing on the next read is
    // the cost.
    this.idCache.delete(name)
    this.metaCache.delete(name)
    return name
  }

  /**
   * Whether the app has an access token that Drive has not just refused,
   * without making a network request. Backs the provider's `isAvailable()`.
   *
   * Yes as well when it cannot get one just now, above all without the network.
   * The user is still signed in, and a write that fails for that is queued,
   * where one without a user is refused.
   *
   * A token Drive answered 401 for is the same as none: every request with it
   * fails the same way. Saying so here keeps the store from sending anything
   * with it, a queued write on every timer tick above all. It is a token again
   * when a request gets through with it, or after {@link REFUSED_TOKEN_TTL_MS}.
   *
   * With a `pin` it is whether there was one as that operation began.
   */
  async hasToken(pin?: DrivePin): Promise<boolean> {
    try {
      const [token] = pin == null ? [await this.askToken()] : await Promise.all([pin.first, pin.next])
      if (!token) return false
      const last = this.refused
      return !(last?.token === token && last.dead && isRecent(last.at, REFUSED_TOKEN_TTL_MS))
    }
    catch (e) {
      return isRetryable(e) && !(await this.isSignedOut(pin))
    }
  }

  /** Whether the app says that nobody is signed in, or was as an operation began. */
  private async isSignedOut(pin?: DrivePin): Promise<boolean> {
    if (this.config.getAccountId == null) return false
    try {
      return await (pin?.account ?? this.askApp()) == null
    }
    catch {
      return false
    }
  }

  /**
   * Drops everything memoised about files. The ids go by themselves when the
   * access token changes; this is for a switch the app knows about before that.
   * Whose a token is stays: that never changes.
   */
  clearCache(): void {
    this.idCache.clear()
    this.metaCache.clear()
    this.nameById.clear()
    this.ownVersions.clear()
    this.ownDeletes.clear()
  }
}
