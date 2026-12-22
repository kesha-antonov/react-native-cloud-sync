import { batchError, type BatchFailure, CloudSyncError, ErrorCode, isCloudSyncError, timedOut } from '../errors'
import { byteLength } from './bytes'
import { chunk } from './concurrency'
import { clampRetryAfterMs } from './records'
import { abortableRequest } from './timeout'

/** Default request timeout. Generous, because a large record on a slow link is normal. */
const DEFAULT_TIMEOUT_MS = 30_000

/**
 * CloudKit Web Services REST client.
 *
 * This is how the `cloudKit` provider reaches a user's PRIVATE database from
 * Android and from the browser, where `CloudKit.framework` does not exist.
 *
 * Why an interactive user token and not a server key: Apple is explicit that a
 * server-to-server key reaches only the *public* database - "Use a
 * server-to-server key to access the public database of a container as the
 * developer who created the key." Sign in with Apple cannot substitute either;
 * per Apple DTS, "The unique user identifiers for Sign in with Apple and
 * CloudKit are not linked." So an interactive `ckWebAuthToken` is not a shortcut
 * this package chose - it is the only mechanism that exists.
 *
 * Deliberately no dependency on CloudKit JS. That library pulls Node's `crypto`
 * for server-to-server signing, which is what killed the last React Native
 * attempt at this (KjellConnelly/react-native-cloudkit pinned v1 because "2.0
 * requires crypto which ... doesn't work with React Native"). The REST API in
 * user-token mode needs no crypto at all: two query parameters on a `fetch`.
 */

export interface CloudKitRestConfig {
  /** e.g. `iCloud.com.example.app`. Must match the app's entitlement exactly. */
  containerIdentifier: string
  /**
   * A CloudKit Console **Client** API token, not a server-to-server key.
   *
   * A client token grants only what the authenticated user could already do, so
   * it is safe to ship in an app binary. A server-to-server private key is not.
   */
  apiToken: string
  environment: 'development' | 'production'
  /** Returns the stored `ckWebAuthToken`, or null when the user has not signed in. */
  getAuthToken: () => Promise<string | null> | string | null
  /**
   * Called with the token to use from now on. Store it where `getAuthToken`
   * reads from.
   *
   * CloudKit accepts each `ckWebAuthToken` for a single round trip and returns
   * its replacement with the response. The client keeps using the newest one by
   * itself while the app runs, but only the app can carry it over a restart:
   * without this, the stored token is already spent on the next launch and the
   * user has to sign in again.
   *
   * The next request waits for the returned promise, so do not call the
   * provider from here.
   */
  onAuthTokenChanged?: (token: string) => Promise<void> | void
  /**
   * Called when CloudKit reports the token is no longer usable, so the host can
   * clear it and prompt for re-auth.
   *
   * This fires more often than you might expect: a `ckWebAuthToken` expires
   * after 30 minutes, or 2 weeks if the user ticked "Keep me signed in" during
   * sign-in. Apple documents no refresh mechanism.
   */
  onAuthExpired?: () => Promise<void> | void
  /** Overridable for tests. Defaults to global `fetch`. */
  fetchImpl?: typeof fetch
  /**
   * Overridable for tests. Defaults to the global `XMLHttpRequest` constructor.
   *
   * Only used for the raw asset-bytes upload/download - `fetch` in React
   * Native exposes no upload-progress events at all, and `XMLHttpRequest.upload
   * .onprogress` (and its response-side `.onprogress`) are what the per-record
   * progress `cloudKitAssets.onProgress` promises actually needs. Every other
   * request in this client stays on `fetch`.
   */
  xhrImpl?: () => XMLHttpRequest
  /**
   * Abandon a request that has not answered in this long. Default 30000. An
   * asset transfer is only abandoned after this long without any progress.
   *
   * React Native's `fetch` has no timeout of its own, so without this a socket
   * that never answers hangs the operation forever - and `isReachable()` is on
   * the path of every read, so one hung probe stalls the whole store.
   */
  timeoutMs?: number
}

/**
 * CloudKit Web Services' own ceiling on a single asset upload, undocumented
 * anywhere except the upload endpoint's own reference page: 15 MB, and the
 * upload URL it hands out is valid for 15 minutes. Native `CKAsset` has no such
 * limit - this is specific to the REST upload-token protocol.
 */
export const MAX_ASSET_UPLOAD_BYTES = 15 * 1024 * 1024

/**
 * The "Asset Dictionary" CloudKit Web Services deals in - what the upload
 * endpoint returns after receiving bytes, and what a fetched record's Asset
 * field value looks like. Passed back verbatim as a record field's value to
 * attach an upload to a record; never reconstructed field-by-field, since it
 * is an opaque blob the server itself validates.
 */
export interface CloudKitAssetDescriptor {
  fileChecksum: string
  size: string | number
  receipt: string
  referenceChecksum?: string
  wrappingKey?: string
  /** Present only when fetching the record that owns this field, not on upload. */
  downloadURL?: string
}

/** Apple's documented maximum number of operations in one request. */
const MAX_BATCH = 200

/**
 * Bytes of values one `/records/modify` call carries.
 *
 * A record may be 1 MB, so 200 of them would be a 200 MB request body. Kept
 * just above the size of the largest single record.
 */
const MAX_BATCH_BYTES = 2 * 1024 * 1024

export const RECORD_TYPE_DEFAULT = 'KVBlob'

/**
 * Record-name prefix for `cloudKitEncrypted`.
 *
 * CloudKit record names are unique per zone regardless of record type, so
 * without it the encrypted and plain providers addressed the same record for
 * the same key: a write to one collided with the other's schema, and a delete
 * through one removed the other's data. The plain `cloudKit` provider rejects
 * keys that start with it, so the two namespaces cannot overlap.
 */
export const ENCRYPTED_RECORD_PREFIX = 'rncs-enc.'
export const VALUE_FIELD = 'value'

/** CloudKit's documented per-record ceiling, excluding assets. */
export const MAX_RECORD_BYTES = 1024 * 1024

interface CloudKitRecordResult {
  recordName?: string
  recordType?: string
  fields?: Record<string, { value?: unknown }>
  serverErrorCode?: string
  reason?: string
  retryAfter?: number
  serverRecord?: { fields?: Record<string, { value?: unknown }>; recordChangeTag?: string }
  /** Epoch millis. CloudKit returns this on every lookup without being asked. */
  modified?: { timestamp?: number }
  /**
   * The record's version. Passing it back on a save turns a blind overwrite
   * into a conditional one - see {@link CloudKitRestClient.saveRecord}.
   */
  recordChangeTag?: string
}

interface CloudKitResponse {
  records?: CloudKitRecordResult[]
  zones?: { zoneID?: { zoneName?: string } }[]
  /**
   * Top-level error fields. Critically, an `AUTHENTICATION_REQUIRED` response is
   * HTTP 421 carrying these at the ROOT with **no `records` array** - so any
   * check that looks for the error inside `records` can never fire. cryptoc's
   * implementation had exactly that bug: its auth handling was unreachable, so
   * an expired token was never cleared and every read and write silently
   * no-opped forever.
   */
  serverErrorCode?: string
  reason?: string
  retryAfter?: number
  redirectURL?: string
  /** Set when a query has more results than one response can carry. */
  continuationMarker?: string
  /** Present only on an `/assets/upload` response. */
  tokens?: { recordName?: string; fieldName?: string; url?: string }[]
}

/** Response headers that carry the replacement token, in the order CloudKit JS reads them. */
const TOKEN_HEADERS = ['X-Apple-CloudKit-Web-Auth-Token', 'X-Apple-CloudKit-Session']

/** How many spent tokens to remember. Only a handful can still be in the app's storage. */
const MAX_SPENT_TOKENS = 50

/** How long a reachability answer is reused. See {@link CloudKitRestClient.isReachable}. */
const REACHABILITY_TTL_MS = 30_000

/** Failures that mean no request can work until the user signs in or the setup is fixed. */
const SIGNED_OUT_CODES = new Set<string>([
  ErrorCode.NOT_SIGNED_IN,
  ErrorCode.AUTH_EXPIRED,
  ErrorCode.CONTAINER_MISCONFIGURED,
])

const UNKNOWN_RECORD_TYPE = /(did not find|unknown) record type/i

interface ModifyOperation {
  operationType: string
  record: { recordType: string; recordName: string; fields?: Record<string, { value: unknown }> }
}

/** Record name used only to prove the container is reachable and authenticated. */
const AVAILABILITY_PROBE_RECORD = '__rncs_availability_probe__'

export class CloudKitRestClient {
  private readonly config: CloudKitRestConfig
  private reachability: { at: number; ok: boolean } | null = null
  private probing: Promise<boolean> | null = null

  /** The token to send next. See {@link CloudKitRestConfig.onAuthTokenChanged}. */
  private token: string | null = null
  /** Tokens already replaced, so an app that has not stored the newest one yet is not believed. */
  private readonly spentTokens = new Set<string>()
  /** What `getAuthToken` answered last. The same answer again is never a new sign-in. */
  private supplied: string | null = null
  /** Counts sign-ins, so that a late answer can be told to be about an earlier one. */
  private session = 0
  /** Settles when the request before has finished with the token. */
  private tail: Promise<void> = Promise.resolve()

  constructor(config: CloudKitRestConfig) {
    this.config = config
  }

  private baseUrl(): string {
    const { containerIdentifier, environment } = this.config
    return `https://api.apple-cloudkit.com/database/1/${encodeURIComponent(containerIdentifier)}/`
      + `${encodeURIComponent(environment)}/private`
  }

  private get fetch(): typeof fetch {
    return this.config.fetchImpl ?? globalThis.fetch
  }

  private async requireAuthToken(): Promise<string> {
    if (!this.config.apiToken)
      throw new CloudSyncError(
        ErrorCode.CONTAINER_MISCONFIGURED,
        '[RNCloudSync] No CloudKit API token configured. Create a Client token in the '
        + 'CloudKit Console under API Access and pass it to configureCloudKit().',
        { provider: 'cloudKit' }
      )

    const token = await this.currentToken()
    if (token == null)
      throw new CloudSyncError(
        ErrorCode.NOT_SIGNED_IN,
        '[RNCloudSync] No CloudKit web auth token. The user must sign in with their '
        + 'Apple ID before the private database can be reached.',
        { provider: 'cloudKit' }
      )

    return token
  }

  /** The newest token of the session the app is in, or null when it is signed out. */
  private async currentToken(): Promise<string | null> {
    const supplied = await this.config.getAuthToken()
    if (!supplied) return null
    const repeated = supplied === this.supplied
    this.supplied = supplied
    if (this.token != null && (repeated || this.spentTokens.has(supplied))) return this.token

    if (supplied !== this.token) {
      this.session += 1
      // A token this client has never seen: a new sign-in.
      this.token = supplied
      this.reachability = null
    }
    return supplied
  }

  /**
   * Takes over the token a response came with, and returns the one its session
   * uses from now on. Never rejects: the request itself has succeeded.
   */
  private async adoptToken(res: Response, sent: string): Promise<string> {
    const next = TOKEN_HEADERS.map(name => res.headers?.get(name)).find(value => !!value)
    if (next == null || next === sent) return sent

    // Signed out, or in as somebody else, while the request was running. Storing
    // the old session's token now would bring that session back.
    if (!(await this.isCurrent(sent))) return sent

    this.spentTokens.add(sent)
    if (this.spentTokens.size > MAX_SPENT_TOKENS)
      this.spentTokens.delete(this.spentTokens.values().next().value!)
    this.token = next
    try {
      await this.config.onAuthTokenChanged?.(next)
    }
    catch (e) {
      // The session goes on without it; only a restart will need a sign-in.
      console.error('[RNCloudSync] onAuthTokenChanged failed, so the CloudKit token was not saved.', e)
    }
    return next
  }

  /** Whether the app is still in the session this token belongs to. */
  private async isCurrent(token: string): Promise<boolean> {
    try {
      return await this.currentToken() === token
    }
    catch {
      // `getAuthToken` failed, which says nothing about a sign-out.
      return this.token === token
    }
  }

  /**
   * Runs one request at a time.
   *
   * A token is spent by the request that carries it, so the next request has to
   * wait for the replacement. Reading or writing many keys at once is what the
   * batch methods are for.
   */
  private async inTurn<T>(fn: () => Promise<T>): Promise<T> {
    const before = this.tail
    let done!: () => void
    this.tail = new Promise<void>((resolve) => {
      done = resolve
    })
    await before
    try {
      return await fn()
    }
    finally {
      done()
    }
  }

  /**
   * `sent` is the token that was refused. When the user has signed in again
   * since, the answer is about the old session and must not end the new one.
   */
  private async handleAuthExpired(sent?: string): Promise<void> {
    if (sent != null && !(await this.isCurrent(sent))) return
    this.reachability = { at: Date.now(), ok: false }
    try {
      await this.config.onAuthExpired?.()
      // The callback may have signed the user in again.
      await this.currentToken()
    }
    catch (e) {
      // The caller needs to hear that auth expired, not that the prompt failed.
      console.error('[RNCloudSync] onAuthExpired threw.', e)
    }
  }

  /**
   * Maps a CloudKit `serverErrorCode` onto the package's shared vocabulary.
   * Codes are from Apple's CloudKit Web Services error reference.
   */
  private async toError(
    code: string | undefined,
    reason: string | undefined,
    retryAfter: number | undefined,
    serverValue?: string | null,
    sent?: string
  ): Promise<CloudSyncError> {
    const message = `[RNCloudSync] CloudKit: ${code ?? 'unknown'}${reason ? ` - ${reason}` : ''}`
    const provider = 'cloudKit'
    const base = { provider, serverErrorCode: code }

    switch (code) {
      case 'AUTHENTICATION_REQUIRED':
      case 'AUTHENTICATION_FAILED':
        await this.handleAuthExpired(sent)
        return new CloudSyncError(ErrorCode.AUTH_EXPIRED, message, base)
      case 'ACCESS_DENIED':
        // A permission failure, not a dead token: CloudKit sends it when the
        // authenticated user lacks rights to the record type, zone or database
        // (security roles set up wrong in the CloudKit Console). Treating it as
        // expired auth signed the user out, and re-signing in changes nothing.
        return new CloudSyncError(ErrorCode.CONTAINER_MISCONFIGURED, message, base)
      case 'QUOTA_EXCEEDED':
        return new CloudSyncError(ErrorCode.QUOTA_EXCEEDED, message, base)
      case 'THROTTLED':
      case 'TRY_AGAIN_LATER':
      case 'ZONE_BUSY':
      case 'INTERNAL_ERROR':
        // All passing trouble on their side. Left unclassified, INTERNAL_ERROR
        // made the store give up on a write instead of trying it again.
        return new CloudSyncError(ErrorCode.RATE_LIMITED, message, {
          ...base,
          retryAfterMs: typeof retryAfter === 'number' ? clampRetryAfterMs(retryAfter * 1000) : undefined,
        })
      case 'CONFLICT':
        return new CloudSyncError(ErrorCode.CONFLICT, message, { ...base, serverValue })
      case 'BAD_REQUEST':
      case 'ZONE_NOT_FOUND':
        return new CloudSyncError(ErrorCode.CONTAINER_MISCONFIGURED, message, base)
      default:
        return new CloudSyncError(ErrorCode.UNKNOWN, message, base)
    }
  }

  /**
   * HTTP-status classification for a response with no CloudKit error envelope
   * of its own to inspect - `post()`'s fallback tail, and the raw asset-bytes
   * transfer, which talks to an opaque single-use upload/download URL rather
   * than a `/records/...` JSON endpoint.
   */
  private async classifyHttpStatus(status: number, sent?: string): Promise<CloudSyncError> {
    if (status === 401 || status === 421) {
      await this.handleAuthExpired(sent)
      return new CloudSyncError(
        ErrorCode.AUTH_EXPIRED,
        `[RNCloudSync] CloudKit returned HTTP ${status}; the web auth token is no longer valid.`,
        { provider: 'cloudKit' }
      )
    }
    if (status === 429 || (status >= 500 && status <= 504 && status !== 501))
      return new CloudSyncError(
        ErrorCode.RATE_LIMITED,
        `[RNCloudSync] CloudKit returned HTTP ${status}.`,
        { provider: 'cloudKit' }
      )

    return new CloudSyncError(
      ErrorCode.UNKNOWN,
      `[RNCloudSync] CloudKit returned HTTP ${status}.`,
      { provider: 'cloudKit' }
    )
  }

  private async post(path: string, body: unknown): Promise<CloudKitResponse> {
    const { status, ok, json, token } = await this.inTurn(() => this.exchange(path, JSON.stringify(body)))

    // Top-level error dict. This is the branch cryptoc's port could never
    // reach - 421 responses carry no `records`, so an error nested-lookup misses
    // it entirely. Check the root BEFORE looking at per-record results.
    if (json?.serverErrorCode != null)
      throw await this.toError(json.serverErrorCode, json.reason, json.retryAfter, undefined, token)

    // HTTP-level failure with no parseable CloudKit error body.
    if (!ok) throw await this.classifyHttpStatus(status, token)

    // Not an empty answer: reading it as one reported every key asked for as absent.
    if (json == null)
      throw new CloudSyncError(
        ErrorCode.UNKNOWN,
        '[RNCloudSync] CloudKit returned a response that is not JSON.',
        { provider: 'cloudKit' }
      )

    // Reached and authenticated, which is all the probe would have found out.
    this.reachability = { at: Date.now(), ok: true }
    return json
  }

  private async exchange(
    path: string,
    body: string
  ): Promise<{ status: number; ok: boolean; json: CloudKitResponse | null; token: string }> {
    const token = await this.requireAuthToken()
    const url
      = `${this.baseUrl()}${path}`
        + `?ckAPIToken=${encodeURIComponent(this.config.apiToken)}`
        + `&ckWebAuthToken=${encodeURIComponent(token)}`

    // Started as soon as the headers are in: the token sent is spent by then,
    // even if the body never arrives. Awaited outside the request's time limit,
    // which is not meant for the app's storage.
    let adopting = Promise.resolve(token)
    try {
      const { res, text } = await abortableRequest(
        async (init) => {
          const response = await this.fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
            ...init,
          })
          adopting = this.adoptToken(response, token)
          return { res: response, text: await response.text() }
        },
        this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        'cloudKit'
      )
      return { status: res.status, ok: res.ok, json: parseResponse(text), token: await adopting }
    }
    catch (e) {
      await adopting
      // A timeout is already a classified, retryable CloudSyncError; re-wrapping
      // it as a network failure would throw away the distinction.
      if (e instanceof CloudSyncError) throw e
      throw new CloudSyncError(
        ErrorCode.NETWORK_UNAVAILABLE,
        // Without the URL, which carries both tokens.
        '[RNCloudSync] CloudKit request failed to reach the server.',
        { provider: 'cloudKit', cause: withoutSecrets(e, [token, this.config.apiToken]) }
      )
    }
  }

  async getRecord(recordName: string, recordType = RECORD_TYPE_DEFAULT): Promise<string | null> {
    return (await this.getRecordWithMeta(recordName, recordType))?.value ?? null
  }

  /**
   * A read that also returns the server's own modification time and the
   * record's change tag.
   *
   * Both come back on a plain lookup whether or not anyone asks, so surfacing
   * them costs nothing - and they are what make {@link resolveByModifiedAt} and
   * conditional writes possible without the app instrumenting its payloads.
   */
  async getRecordWithMeta(
    recordName: string,
    recordType = RECORD_TYPE_DEFAULT
  ): Promise<{ value: string; modifiedAt?: number; recordChangeTag?: string } | null> {
    const json = await this.post('/records/lookup', {
      records: [{ recordName }],
    })

    const record = lookupResult(json, recordName)

    if (record.serverErrorCode != null) {
      // A record that simply is not there is a normal outcome, not a failure.
      // Note the real code is NOT_FOUND - `UNKNOWN_ITEM` is a CloudKit
      // *framework* code and never appears in Web Services responses, so
      // matching on it (as cryptoc did) silently misclassifies every miss.
      if (record.serverErrorCode === 'NOT_FOUND') return null
      throw await this.toError(record.serverErrorCode, record.reason, record.retryAfter)
    }
    assertRecordType(record, recordType)

    const value = record.fields?.[VALUE_FIELD]?.value
    if (typeof value !== 'string') return null

    return {
      value,
      modifiedAt: typeof record.modified?.timestamp === 'number'
        ? record.modified.timestamp
        : undefined,
      recordChangeTag: record.recordChangeTag,
    }
  }

  /**
   * Reads many records in one request.
   *
   * `/records/lookup` has taken an array of record ids since the API shipped,
   * so reading 200 keys one at a time was 200 round trips for no reason - and
   * 200 chances to be throttled. Results are matched back by `recordName`
   * rather than by position, because CloudKit does not promise the response
   * preserves request order.
   */
  async getRecords(
    recordNames: string[],
    recordType = RECORD_TYPE_DEFAULT
  ): Promise<(string | null)[]> {
    return (await this.getRecordsWithMeta(recordNames, recordType)).map(r => r?.value ?? null)
  }

  /**
   * {@link getRecords} plus each record's server modification time and change
   * tag - the batch form of {@link getRecordWithMeta}. Free for the same
   * reason: `/records/lookup` returns both whether or not anyone asks.
   */
  async getRecordsWithMeta(
    recordNames: string[],
    recordType = RECORD_TYPE_DEFAULT
  ): Promise<({ value: string; modifiedAt?: number; recordChangeTag?: string } | null)[]> {
    if (recordNames.length === 0) return []

    const found = new Map<string, { value: string; modifiedAt?: number; recordChangeTag?: string }>()

    for (const batch of chunk(recordNames, MAX_BATCH)) {
      const json = await this.post('/records/lookup', {
        records: batch.map(recordName => ({ recordName })),
      })

      const answered = new Set<string>()
      for (const [i, record] of (json.records ?? []).entries()) {
        // An error may come without the name, and must not pass for "absent".
        const recordName = record.recordName ?? batch[i]
        if (recordName == null) continue
        answered.add(recordName)
        if (record.serverErrorCode != null) {
          // Absent is absent, per record - one missing key must not fail the
          // whole batch the way an atomic *write* legitimately does.
          if (record.serverErrorCode === 'NOT_FOUND') continue
          throw await this.toError(record.serverErrorCode, record.reason, record.retryAfter)
        }
        assertRecordType(record, recordType)
        const value = record.fields?.[VALUE_FIELD]?.value
        if (typeof value === 'string')
          found.set(recordName, {
            value,
            modifiedAt: typeof record.modified?.timestamp === 'number'
              ? record.modified.timestamp
              : undefined,
            recordChangeTag: record.recordChangeTag,
          })
      }
      const unanswered = batch.find(recordName => !answered.has(recordName))
      if (unanswered != null) throw noAnswer(unanswered)
    }

    return recordNames.map(name => found.get(name) ?? null)
  }

  /**
   * Writes many records, up to 200 per request.
   *
   * `atomic: false`, deliberately: a batch is a convenience for the caller, not
   * a transaction they asked for, and one bad record should not discard the
   * other 199. When some records fail, the rejection lists them in `failures`
   * and everything else has been written.
   */
  async saveRecords(
    entries: [string, string][],
    recordType = RECORD_TYPE_DEFAULT
  ): Promise<void> {
    const sized = entries.map(([recordName, value]) => ({
      recordName, value, bytes: assertRecordSize(value, `'${recordName}'`),
    }))

    await this.modifyMany(chunkBySize(sized).map(batch => batch.map(({ recordName, value }) => ({
      operationType: 'forceUpdate',
      record: { recordType, recordName, fields: { [VALUE_FIELD]: { value } } },
    }))))
  }

  /** Deletes many records, with the same per-record rules. */
  async deleteRecords(recordNames: string[], recordType = RECORD_TYPE_DEFAULT): Promise<void> {
    await this.modifyMany(chunk(recordNames, MAX_BATCH).map(batch => batch.map(recordName => ({
      operationType: 'forceDelete',
      record: { recordType, recordName },
    }))))
  }

  private async modifyMany(batches: ModifyOperation[][]): Promise<void> {
    const failures: BatchFailure[] = []

    for (const [index, operations] of batches.entries()) {
      let json: CloudKitResponse
      try {
        json = await this.post('/records/modify', { atomic: false, operations })
      }
      catch (e) {
        // Nothing written yet: the whole call failed. Later on, only what is left did.
        if (index === 0 || !isCloudSyncError(e)) throw e
        for (const { record } of batches.slice(index).flat())
          failures.push({ key: record.recordName, error: e })
        break
      }

      for (const [i, result] of (json.records ?? []).entries()) {
        if (result.serverErrorCode == null) continue
        // Deleting something that was never there is the end state the caller
        // asked for.
        const { operationType, record } = operations[i] ?? operations[0]
        if (result.serverErrorCode === 'NOT_FOUND' && operationType === 'forceDelete') continue
        failures.push({
          key: result.recordName ?? record.recordName,
          error: await this.toError(result.serverErrorCode, result.reason, result.retryAfter),
        })
      }
    }

    if (failures.length > 0) throw batchError(failures)
  }

  async saveRecord(
    recordName: string,
    value: string,
    recordType = RECORD_TYPE_DEFAULT
  ): Promise<void> {
    assertRecordSize(value, 'Value')
    await this.saveFields(recordName, { [VALUE_FIELD]: { value } }, recordType)
  }

  /**
   * Creates or replaces fields on `recordName`. Shared by {@link saveRecord} (a
   * `value` field) and {@link uploadAsset} (an Asset field plus its `__size`
   * sidecar).
   *
   * `forceUpdate` creates the record when it is not there, so one request does
   * for both. Last-write-wins, matching the native provider's `.changedKeys`
   * save policy so both platforms resolve concurrent writes identically.
   */
  private async saveFields(
    recordName: string,
    fields: Record<string, { value: unknown }>,
    recordType: string
  ): Promise<void> {
    // `atomic` defaults to true server-side. Setting it explicitly documents the
    // intent and keeps behaviour stable if that default ever changes.
    const json = await this.post('/records/modify', {
      atomic: true,
      operations: [{ operationType: 'forceUpdate', record: { recordType, recordName, fields } }],
    })
    const result = json.records?.[0]
    if (result?.serverErrorCode == null) return

    const serverValue = result.serverRecord?.fields?.[VALUE_FIELD]?.value
    throw await this.toError(
      result.serverErrorCode,
      result.reason,
      result.retryAfter,
      typeof serverValue === 'string' ? serverValue : null
    )
  }

  /**
   * Uploads `bytes` as `fieldName` on `recordName`, via CloudKit Web Services'
   * asset-upload protocol: request a single-use upload URL, POST the raw bytes
   * to it, then attach the descriptor it returns (plus a `__size` sidecar, so
   * a later {@link fetchAsset} can report real download progress) to the
   * record.
   *
   * `onProgress` reports real bytes transferred, via `XMLHttpRequest` rather
   * than `fetch` - see {@link CloudKitRestConfig.xhrImpl}.
   */
  async uploadAsset(
    recordName: string,
    fieldName: string,
    bytes: Uint8Array,
    onProgress?: (bytesTransferred: number, bytesTotal: number) => void,
    recordType = RECORD_TYPE_DEFAULT
  ): Promise<void> {
    if (bytes.length > MAX_ASSET_UPLOAD_BYTES)
      throw new CloudSyncError(
        ErrorCode.PAYLOAD_TOO_LARGE,
        `[RNCloudSync] Asset is ${bytes.length} bytes; CloudKit Web Services caps a single asset `
        + `upload at ${MAX_ASSET_UPLOAD_BYTES} bytes. Use the googleDrive provider for larger files `
        + `on Android and web.`,
        { provider: 'cloudKit', limitBytes: MAX_ASSET_UPLOAD_BYTES, actualBytes: bytes.length }
      )

    const uploadUrl = await this.requestAssetUploadUrl(recordType, recordName, fieldName)
    const descriptor = await this.putAssetBytes(uploadUrl, bytes, onProgress)

    await this.saveFields(recordName, {
      [fieldName]: { value: descriptor },
      [`${fieldName}__size`]: { value: bytes.length },
    }, recordType)
  }

  /**
   * Downloads the bytes behind `fieldName` on `recordName`, or `null` when the
   * record or the field's asset does not exist.
   *
   * A fetched record's Asset field carries a `downloadURL` - that is the only
   * step this needs beyond the usual record lookup; there is no separate
   * "request a download token" round trip the way upload has one.
   */
  async fetchAsset(
    recordName: string,
    fieldName: string,
    onProgress?: (bytesTransferred: number, bytesTotal: number) => void,
    recordType = RECORD_TYPE_DEFAULT
  ): Promise<Uint8Array | null> {
    const json = await this.post('/records/lookup', { records: [{ recordName }] })
    const record = lookupResult(json, recordName)

    if (record.serverErrorCode != null) {
      if (record.serverErrorCode === 'NOT_FOUND') return null
      throw await this.toError(record.serverErrorCode, record.reason, record.retryAfter)
    }
    assertRecordType(record, recordType)

    const asset = record.fields?.[fieldName]?.value as CloudKitAssetDescriptor | undefined
    if (asset?.downloadURL == null) return null

    // CloudKit Web Services hands back the download URL as a template with a
    // literal `${f}` where the file name goes; the client is expected to fill
    // it in. Requesting the template verbatim asks for a path that does not
    // exist.
    if (typeof asset.downloadURL !== 'string') return null
    const downloadUrl = asset.downloadURL.replace('${f}', encodeURIComponent(fieldName))
    return await this.fetchAssetBytes(assertHttpsUrl(downloadUrl, 'download'), onProgress)
  }

  private async requestAssetUploadUrl(
    recordType: string, recordName: string, fieldName: string
  ): Promise<string> {
    const json = await this.post('/assets/upload', {
      tokens: [{ recordType, recordName, fieldName }],
    })

    const url = json.tokens?.[0]?.url
    if (typeof url !== 'string')
      throw new CloudSyncError(
        ErrorCode.UNKNOWN,
        '[RNCloudSync] CloudKit did not return an asset upload URL.',
        { provider: 'cloudKit' }
      )

    return assertHttpsUrl(url, 'upload')
  }

  /**
   * Gives up on a transfer that has stopped moving, rather than on one that is
   * merely long: 15 MB over a slow uplink takes minutes and is not a failure.
   */
  private watchForStall(
    req: XMLHttpRequest,
    reject: (e: CloudSyncError) => void
  ): { reset: () => void; stop: () => void } {
    const ms = this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    const stop = (): void => clearTimeout(timer)
    const giveUp = (): void => {
      stop()
      reject(timedOut(ms, 'cloudKit'))
      req.abort()
    }
    const reset = (): void => {
      stop()
      timer = setTimeout(giveUp, ms)
    }
    req.ontimeout = giveUp
    reset()
    return { reset, stop }
  }

  private get xhr(): () => XMLHttpRequest {
    return this.config.xhrImpl ?? (() => new XMLHttpRequest())
  }

  /**
   * POSTs raw bytes to a single-use CKWS asset-upload URL, reporting real
   * upload progress via `XMLHttpRequest.upload.onprogress` - `fetch` exposes no
   * upload-progress events in React Native. Scoped to just this one call:
   * every other CloudKit REST request stays on `fetch` through `post()`, for
   * the timeout/error handling already built there.
   */
  private putAssetBytes(
    url: string,
    bytes: Uint8Array,
    onProgress?: (bytesTransferred: number, bytesTotal: number) => void
  ): Promise<CloudKitAssetDescriptor> {
    return new Promise((resolve, reject) => {
      const req = this.xhr()
      req.open('POST', url)
      const stall = this.watchForStall(req, reject)

      req.upload.onprogress = (e) => {
        stall.reset()
        if (e.lengthComputable) onProgress?.(e.loaded, e.total)
      }

      req.onload = () => {
        stall.stop()
        if (req.status < 200 || req.status >= 300) {
          this.classifyHttpStatus(req.status).then(reject).catch(reject)
          return
        }

        try {
          const json = JSON.parse(req.responseText) as { singleFile?: CloudKitAssetDescriptor }
          if (json.singleFile == null) throw new Error('response had no singleFile')
          onProgress?.(bytes.length, bytes.length)
          resolve(json.singleFile)
        }
        catch (e) {
          reject(new CloudSyncError(
            ErrorCode.UNKNOWN,
            '[RNCloudSync] CloudKit did not return an asset descriptor after upload.',
            { provider: 'cloudKit', cause: e }
          ))
        }
      }

      req.onerror = () => {
        stall.stop()
        reject(new CloudSyncError(
          ErrorCode.NETWORK_UNAVAILABLE,
          '[RNCloudSync] CloudKit asset upload failed to reach the server.',
          { provider: 'cloudKit' }
        ))
      }

      req.send(bytes)
    })
  }

  /**
   * GETs raw bytes from a record's asset `downloadURL`, reporting real
   * download progress via `XMLHttpRequest.onprogress`, for the same reason
   * {@link putAssetBytes} uses XHR rather than `fetch`.
   *
   * Treated as self-contained, the same way the upload URL is (Apple's own
   * reference issues that one with no `ckAPIToken`/`ckWebAuthToken` at all) -
   * if that assumption is ever wrong for a download URL specifically, it
   * surfaces as an HTTP-level auth failure here rather than a silent wrong
   * answer.
   */
  private fetchAssetBytes(
    url: string,
    onProgress?: (bytesTransferred: number, bytesTotal: number) => void
  ): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      const req = this.xhr()
      req.open('GET', url)
      req.responseType = 'arraybuffer'
      const stall = this.watchForStall(req, reject)

      req.onprogress = (e) => {
        stall.reset()
        if (e.lengthComputable) onProgress?.(e.loaded, e.total)
      }

      req.onload = () => {
        stall.stop()
        if (req.status < 200 || req.status >= 300) {
          this.classifyHttpStatus(req.status).then(reject).catch(reject)
          return
        }

        const buf = req.response as ArrayBuffer
        onProgress?.(buf.byteLength, buf.byteLength)
        resolve(new Uint8Array(buf))
      }

      req.onerror = () => {
        stall.stop()
        reject(new CloudSyncError(
          ErrorCode.NETWORK_UNAVAILABLE,
          '[RNCloudSync] CloudKit asset download failed to reach the server.',
          { provider: 'cloudKit' }
        ))
      }

      req.send()
    })
  }

  /**
   * A write that fails instead of clobbering, when the server's copy has moved
   * on since `recordChangeTag` was read.
   *
   * The normal `saveRecord` is last-write-wins - the right default for the
   * common case, and what the native provider's `.changedKeys` save policy
   * does, so both platforms agree. But last-write-wins means a genuine
   * concurrent edit is destroyed silently, and `ERR_CONFLICT` carries
   * `serverValue` precisely so an app can merge instead. Without a conditional
   * write, that error could never actually fire and the merge path was
   * unreachable.
   *
   * Read the tag with {@link getRecordWithMeta}, pass it here, and handle
   * `ERR_CONFLICT` by merging `serverValue` and retrying.
   */
  async saveRecordIfUnchanged(
    recordName: string,
    value: string,
    recordChangeTag: string,
    recordType = RECORD_TYPE_DEFAULT
  ): Promise<void> {
    assertRecordSize(value, 'Value')

    // `update` (rather than `forceUpdate`) is the conditional form: with a
    // change tag present, CloudKit rejects the write if the server's tag has
    // moved on.
    const json = await this.post('/records/modify', {
      atomic: true,
      operations: [{
        operationType: 'update',
        record: {
          recordType,
          recordName,
          recordChangeTag,
          fields: { [VALUE_FIELD]: { value } },
        },
      }],
    })

    const result = json.records?.[0]
    if (result?.serverErrorCode == null) return

    const serverValue = result.serverRecord?.fields?.[VALUE_FIELD]?.value
    throw await this.toError(
      result.serverErrorCode,
      result.reason,
      result.retryAfter,
      typeof serverValue === 'string' ? serverValue : null
    )
  }

  async deleteRecord(recordName: string, recordType = RECORD_TYPE_DEFAULT): Promise<void> {
    const json = await this.post('/records/modify', {
      atomic: true,
      operations: [
        { operationType: 'forceDelete', record: { recordType, recordName } },
      ],
    })
    const result = json.records?.[0]
    if (result?.serverErrorCode == null) return
    // Deleting something that was never there is a success from the caller's
    // point of view - the desired end state already holds.
    if (result.serverErrorCode === 'NOT_FOUND') return
    throw await this.toError(result.serverErrorCode, result.reason, result.retryAfter)
  }

  async queryRecordNames(recordType = RECORD_TYPE_DEFAULT): Promise<string[]> {
    const names: string[] = []
    const seenMarkers = new Set<string>()
    let continuationMarker: string | undefined

    // `/records/query` caps a response at 200 records and hands back a
    // continuation marker for the rest. Taking only the first page silently
    // truncated `getAllKeys()`, and `migrate()` is built on `getAllKeys()` - so
    // it showed up as a migration that quietly copied part of the data and
    // reported success.
    do {
      const json: CloudKitResponse = await this.queryPage({
        query: { recordType },
        resultsLimit: MAX_BATCH,
        // Names only. Without this every page carries every record's full
        // value - up to 200 records of up to 1 MB each - just to read names.
        desiredKeys: [],
        ...(continuationMarker != null ? { continuationMarker } : {}),
      })

      for (const record of json.records ?? [])
        if (typeof record.recordName === 'string') names.push(record.recordName)

      continuationMarker = json.continuationMarker
      // A server that repeats a marker would loop forever; stop instead.
      if (continuationMarker != null) {
        if (seenMarkers.has(continuationMarker)) break
        seenMarkers.add(continuationMarker)
      }
    } while (continuationMarker != null)

    return names
  }

  /**
   * One page of a query. A record type nobody has saved yet does not exist in
   * the schema, and CloudKit rejects a query for it - which for the caller is
   * simply an empty store, as it is on the native path.
   */
  private async queryPage(body: Record<string, unknown>): Promise<CloudKitResponse> {
    try {
      return await this.post('/records/query', body)
    }
    catch (e) {
      if (isCloudSyncError(e) && e.serverErrorCode === 'BAD_REQUEST' && UNKNOWN_RECORD_TYPE.test(e.message))
        return {}
      throw e
    }
  }

  /**
   * Whether the user is signed in, as far as this client can tell. Backs the
   * provider's `isAvailable()`.
   *
   * Unavailable means nobody is signed in, not that the network is down.
   * Answering false while offline made the store treat the user as signed out:
   * writes were rejected instead of queued, and reads reported "not signed in".
   *
   * The probe is a network round trip and the store asks before every operation,
   * so the answer is held briefly, shared between callers, and refreshed for free
   * by every other request that gets through.
   */
  async isReachable(): Promise<boolean> {
    if (!this.config.apiToken || await this.currentToken() == null) return false

    if (this.reachability != null && Date.now() - this.reachability.at < REACHABILITY_TTL_MS)
      return this.reachability.ok

    this.probing ??= this.probe().finally(() => {
      this.probing = null
    })
    return await this.probing
  }

  private async probe(): Promise<boolean> {
    const session = this.session
    let ok = true
    try {
      // Null and NOT_FOUND both mean reachable and authenticated.
      await this.getRecord(AVAILABILITY_PROBE_RECORD)
    }
    catch (e) {
      ok = !(isCloudSyncError(e) && SIGNED_OUT_CODES.has(e.code))
    }
    // Somebody signed in meanwhile, so that was about the session before.
    if (session !== this.session) return await this.probe()
    this.reachability = { at: Date.now(), ok }
    return ok
  }

  /** Whether the app has a token to offer. No network. */
  async hasAuthToken(): Promise<boolean> {
    return await this.currentToken() != null
  }

  /**
   * Drops the memoised reachability answer.
   *
   * Called on an account switch: that answer was recorded for the previous
   * user's web auth token and says nothing about the new one.
   */
  clearCache(): void {
    this.reachability = null
  }
}

/**
 * The lookup result for `recordName`.
 *
 * A result naming a *different* record is never taken as this one's: serving
 * it would hand key B's value back as key A's. Only an entry with no
 * `recordName` at all - the shape of a per-record error - may stand in for the
 * requested one.
 */
function lookupResult(json: CloudKitResponse, recordName: string): CloudKitRecordResult {
  const records = json.records ?? []
  const record = records.find(r => r.recordName === recordName)
    ?? records.find(r => r.recordName == null)
  if (record == null) throw noAnswer(recordName)
  return record
}

/** CloudKit answers for every record asked about, so silence is a fault, not an absence. */
function noAnswer(recordName: string): CloudSyncError {
  return new CloudSyncError(
    ErrorCode.UNKNOWN,
    `[RNCloudSync] CloudKit's response says nothing about record "${recordName}".`,
    { provider: 'cloudKit' }
  )
}

/** A copy of a failure of `fetch` that is safe to log: some implementations put the URL in it. */
function withoutSecrets(e: unknown, secrets: string[]): Error {
  let message = e instanceof Error ? e.message : String(e)
  for (const secret of secrets)
    for (const form of [encodeURIComponent(secret), secret])
      if (form.length > 0) message = message.split(form).join('[redacted]')
  const copy = new Error(message)
  if (e instanceof Error) copy.name = e.name
  return copy
}

/**
 * Record names are unique across record types, so a lookup by name can return
 * a record of another type - one another provider (or another app sharing the
 * container) wrote. Reading it as this type would serve foreign data under
 * this key, so a mismatch is an error, as it is on the native path.
 */
function assertRecordType(record: CloudKitRecordResult, recordType: string): void {
  if (record.recordType != null && record.recordType !== recordType)
    throw new CloudSyncError(
      ErrorCode.INVALID_KEY,
      `[RNCloudSync] Record "${record.recordName ?? ''}" is a ${record.recordType}, not a ${recordType}.`,
      { provider: 'cloudKit' }
    )
}

/**
 * Asset bytes travel to and from URLs the server hands out, not ones this
 * client builds. Plain HTTP would put the user's file on the wire unencrypted
 * (and let anything on-path substitute the download), so only HTTPS is used.
 */
function assertHttpsUrl(url: string, kind: 'upload' | 'download'): string {
  if (!/^https:\/\/[^/?#]+/i.test(url))
    throw new CloudSyncError(
      ErrorCode.UNKNOWN,
      `[RNCloudSync] CloudKit returned a non-HTTPS asset ${kind} URL; refusing to use it.`,
      { provider: 'cloudKit', serverErrorCode: 'UNTRUSTED_URL' }
    )
  return url
}

/** A response body, or null when it is not JSON (an HTML error page from something in between). */
function parseResponse(text: string): CloudKitResponse | null {
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'object' ? parsed : null
  }
  catch {
    return null
  }
}

/** The size of `value` in bytes, or a throw when a record cannot hold it. */
function assertRecordSize(value: string, what: string): number {
  const bytes = byteLength(value)
  if (bytes > MAX_RECORD_BYTES)
    throw new CloudSyncError(
      ErrorCode.PAYLOAD_TOO_LARGE,
      `[RNCloudSync] ${what} is ${bytes} bytes; CloudKit records are limited to ${MAX_RECORD_BYTES}. `
      + 'Use the store facade with tiering enabled to route large values elsewhere.',
      { provider: 'cloudKit', limitBytes: MAX_RECORD_BYTES, actualBytes: bytes }
    )
  return bytes
}

/** Runs of at most {@link MAX_BATCH} records and {@link MAX_BATCH_BYTES} of values. */
function chunkBySize<T extends { bytes: number }>(items: T[]): T[][] {
  const out: T[][] = []
  let total = 0
  for (const item of items) {
    const current = out[out.length - 1]
    if (current == null || current.length === MAX_BATCH || total + item.bytes > MAX_BATCH_BYTES) {
      out.push([item])
      total = item.bytes
    }
    else {
      current.push(item)
      total += item.bytes
    }
  }
  return out
}

// Re-exported from its own module so the tiering and key-validation paths can
// use it without importing a REST client. Kept exported here because it has
// been part of this module's surface since the first release.
export { byteLength } from './bytes'
