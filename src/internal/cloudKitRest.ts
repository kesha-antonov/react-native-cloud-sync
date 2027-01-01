import {
  batchError, type BatchFailure, cancelled, CloudSyncError, ErrorCode, isCloudSyncError, isRetryable, normalizeError,
  requiresUserAction, timedOut,
} from '../errors'
import { byteLength } from './bytes'
import { chunk } from './concurrency'
import { assertValue } from './keys'
import { isNetworkFailure } from './networkFailure'
import { clampRetryAfterMs, withoutSecrets } from './records'
import { abortableRequest, callApp, isRecent, isTimeout } from './timeout'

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
  /**
   * Returns the stored `ckWebAuthToken`, or null when the user has not signed in.
   *
   * What it rejects with counts as nobody being signed in, except for a failure
   * of the network, where an app keeps the token on a server of its own. The
   * user is still there then, and their writes are queued.
   */
  getAuthToken: () => Promise<string | null> | string | null
  /**
   * Who is signed in, as the app knows it: any id that stays the same for one
   * Apple ID and differs for another, for example your own user id. Null when
   * nobody is.
   *
   * The store uses the id to keep a write queued for one user out of another
   * user's database. Without this the client asks CloudKit for the user record
   * name behind the token, once per sign-in, which needs the network: a write
   * that fails offline before that cannot be told from one made under the
   * account before. With this the answer is there at once.
   */
  getAccountId?: () => Promise<string | null> | string | null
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
   * clear it and prompt for re-auth. Once per token, however many requests come
   * back refused with it. Until `getAuthToken` returns another one the provider
   * reports itself signed out.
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
   *
   * Also how long the functions given here may take to answer. Requests wait
   * for one another, and so for them. With 0 or `Infinity` there is no limit.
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

/**
 * A sign-in to CloudKit, noted at one moment. A call that is given one belongs
 * to it, however late it starts. See {@link CloudKitRestClient.begin}.
 */
export interface CloudKitPin {
  /** Which session of the client it was, {@link NOBODY} when signed out. */
  readonly session: Promise<number>
  /** Who the app said was signed in at that moment, where it says. */
  readonly account?: Promise<string | null>
  /** The key-value calls are about the default zone, where the records were up to 0.6.0. */
  readonly defaultZone?: boolean
}

/** The session number while nobody has signed in. The first sign-in is number 1. */
const NOBODY = 0

interface SignIn {
  token: string
  session: number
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
 * The record zone the key-value records live in, here and on the native path.
 *
 * Not the default zone, which works through a batch one record at a time:
 * about 85 ms a record saved and 125 ms a record deleted, measured, against 7
 * and 40 in a zone of the app's own. Two hundred saves take a second and a
 * half there instead of seventeen.
 *
 * Nobody has to set it up: the first save of a user makes it. Until then it is
 * not there, which to a read, a delete and a listing is an empty store. Assets
 * stay where the caller puts them, the default zone unless told otherwise.
 */
export const KV_ZONE = 'RNCloudSync'

const KV_ZONE_ID = { zoneName: KV_ZONE }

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

/** One zone of a `changes/zone` answer: a page of its change feed. */
interface CloudKitZoneResult {
  zoneID?: { zoneName?: string }
  serverErrorCode?: string
  reason?: string
  retryAfter?: number
  /** What changed, oldest first. A removed record has `deleted` and no type. */
  records?: (CloudKitRecordResult & { deleted?: boolean })[]
  /** Where the next page starts. */
  syncToken?: string
  moreComing?: boolean
}

interface CloudKitResponse {
  records?: CloudKitRecordResult[]
  zones?: CloudKitZoneResult[]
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
  /** Present only on a `users/caller` response. */
  userRecordName?: unknown
}

/** An answer, and the token of the sign-in it was given to. An error in it may be about that one. */
type Answered = CloudKitResponse & { sent: string }

/** A response as it came in, and the token its session uses from now on. */
interface Exchange {
  status: number
  ok: boolean
  /** Null when it is no JSON. */
  json: CloudKitResponse | null
  token: string
}

/** What CloudKit says about a request, a record or a zone that went wrong. */
type CloudKitFailure = Pick<CloudKitResponse, 'serverErrorCode' | 'reason' | 'retryAfter'>

/** Response headers that carry the replacement token, in the order CloudKit JS reads them. */
const TOKEN_HEADERS = ['X-Apple-CloudKit-Web-Auth-Token', 'X-Apple-CloudKit-Session']

/** How many spent tokens to remember. Only a handful can still be in the app's storage. */
const MAX_SPENT_TOKENS = 50

/** For how many sign-ins to remember whose they were. What still runs belongs to the last few. */
const MAX_CALLERS = 10

/** How long a reachability answer is reused. See {@link CloudKitRestClient.isReachable}. */
const REACHABILITY_TTL_MS = 30_000

/**
 * How long a token CloudKit has refused counts as nobody being signed in,
 * without asking again. A session that has ended does not come back, but a
 * token refused by mistake is tried again after this.
 */
const REFUSED_TOKEN_TTL_MS = 5 * 60_000

/** Failures that mean no request can work until the user signs in or the setup is fixed. */
const SIGNED_OUT_CODES = new Set<string>([
  ErrorCode.NOT_SIGNED_IN,
  ErrorCode.AUTH_EXPIRED,
  ErrorCode.CONTAINER_MISCONFIGURED,
])

const UNKNOWN_RECORD_TYPE = /(did not find|unknown) record type/i

/** Documented failures that say nothing about whether the zone is there. */
const NOT_ABOUT_THE_ZONE = new Set<string>([
  'ACCESS_DENIED',
  'ATOMIC_ERROR',
  'AUTHENTICATION_FAILED',
  'AUTHENTICATION_REQUIRED',
  'CONFLICT',
  'EXISTS',
  'INTERNAL_ERROR',
  'QUOTA_EXCEEDED',
  'THROTTLED',
  'TRY_AGAIN_LATER',
  'UNIQUE_FIELD_ERROR',
  'VALIDATING_REFERENCE_ERROR',
  'ZONE_BUSY',
])

/** What an answer says about the key-value zone. */
type ZoneState = 'there' | 'missing' | 'unclear'

interface ModifyOperation {
  operationType: 'forceUpdate' | 'update' | 'forceDelete'
  record: {
    recordType: string
    recordName: string
    recordChangeTag?: string
    fields?: Record<string, { value: unknown }>
  }
}

/**
 * Record name used only to prove the container is reachable and authenticated.
 * Apple rules out names that begin with an underscore.
 */
const AVAILABILITY_PROBE_RECORD = 'rncs-availability-probe'

export class CloudKitRestClient {
  private readonly config: CloudKitRestConfig
  private readonly limitMs: number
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
  /** What {@link sessionNow} gives in this turn. */
  private latest: Promise<number> | null = null
  /** Settles when the request before has finished with the token. */
  private tail: Promise<void> = Promise.resolve()
  /** The sign-in in which the server was already asked whether the zone is there. */
  private zoneAsked = -1
  /** Whose the latest sign-ins are, by session, as CloudKit answered. Asked once for each. */
  private readonly callers = new Map<number, Promise<string | null>>()
  /** The last token of the sign-ins that ended before CloudKit had said whose they were. */
  private readonly ended = new Map<number, string>()
  /** The token `onAuthExpired` was last called about, and when CloudKit last refused it. */
  private refused: { token: string; at: number } | null = null
  /**
   * Record types whose query CloudKit has refused, so the next listing does not
   * spend a request on asking again. See {@link CloudKitRestClient.queryRecordNames}.
   */
  private readonly unindexed = new Set<string>()

  constructor(config: CloudKitRestConfig) {
    this.config = config
    const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.limitMs = timeoutMs > 0 ? timeoutMs : Infinity
  }

  private baseUrl(database: 'private' | 'public' = 'private'): string {
    const { containerIdentifier, environment } = this.config
    return `https://api.apple-cloudkit.com/database/1/${encodeURIComponent(containerIdentifier)}/`
      + `${encodeURIComponent(environment)}/${database}`
  }

  /**
   * Called as a plain function, never as a method of this client: a browser's
   * `fetch` refuses any receiver but its own window ("Illegal invocation").
   */
  private callFetch(url: string, init: RequestInit): Promise<Response> {
    const impl = this.config.fetchImpl ?? globalThis.fetch
    return impl(url, init)
  }

  /**
   * The sign-in an operation starts in. Each request it makes later is checked
   * against it, see {@link post}: requests wait for one another, a batch is
   * several of them, and the app may hand over another user's token before the
   * last one is sent.
   *
   * The key-value calls take one as their last argument, for a caller whose
   * operation began earlier than the call. The app is asked for its token
   * before this returns.
   */
  begin(defaultZone = false): CloudKitPin {
    const account = this.config.getAccountId == null ? undefined : this.askApp()
    const session = this.config.apiToken
      // Notices a sign-in the app has made since the last request.
      ? this.current().then(current => current?.session ?? NOBODY)
      : Promise.resolve(NOBODY)
    // Looked at by the operation's first request. Until then nobody listens,
    // which is not the same as nobody ever will.
    account?.catch(() => undefined)
    session.catch(() => undefined)
    return { account, session, defaultZone }
  }

  private async requireSignIn(): Promise<SignIn> {
    if (!this.config.apiToken)
      throw new CloudSyncError(
        ErrorCode.CONTAINER_MISCONFIGURED,
        '[RNCloudSync] No CloudKit API token configured. Create a Client token in the '
        + 'CloudKit Console under API Access and pass it to configureCloudKit().',
        { provider: 'cloudKit' }
      )

    const current = await this.current()
    if (current == null) throw nobodySignedIn()
    return current
  }

  /**
   * The newest token of the session the app is in, or null when it is signed out.
   *
   * With the number of that session, and only ever together: by the time the
   * caller goes on, somebody else may have found another user signed in.
   */
  private async current(): Promise<SignIn | null> {
    let supplied: string | null
    try {
      supplied = await callApp(() => this.config.getAuthToken(), this.limitMs, 'cloudKit')
    }
    catch (e) {
      throw noToken(e)
    }
    if (!supplied) return null
    const repeated = supplied === this.supplied
    this.supplied = supplied
    if (this.token != null && (repeated || this.spentTokens.has(supplied)))
      return { token: this.token, session: this.session }

    if (supplied !== this.token) {
      if (this.token != null) void this.keepEnded(this.session, this.token)
      this.session += 1
      // A token this client has never seen: a new sign-in.
      this.token = supplied
      this.reachability = null
      // The tokens spent so far were the previous sign-in's. Kept, one of them
      // handed over again later, by an app that stores a token per profile for
      // example, would be answered with the token of whoever is signed in then.
      this.spentTokens.clear()
    }
    return { token: supplied, session: this.session }
  }

  /** Keeps the token of a sign-in that is over for {@link callerOf}, no longer than that needs it. */
  private async keepEnded(session: number, token: string): Promise<void> {
    if (this.config.getAccountId != null) return
    this.ended.set(session, token)
    this.ended.delete(session - MAX_CALLERS)
    if (await this.callers.get(session)?.catch(() => null) != null) this.ended.delete(session)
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
      await callApp(() => this.config.onAuthTokenChanged?.(next), this.limitMs, 'cloudKit')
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
      return (await this.current())?.token === token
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
   *
   * The app is told once per token. One ended session comes back refused many
   * times: requests wait for one another and fail in a row, and a store asks
   * whether CloudKit is there before every operation and on every flush. A
   * sign-in prompt for each of those would never go away.
   */
  private async handleAuthExpired(sent: string): Promise<void> {
    if (!(await this.isCurrent(sent))) return
    const now = Date.now()
    this.reachability = { at: now, ok: false }
    const told = this.refused?.token === sent
    this.refused = { token: sent, at: now }
    if (told) return
    try {
      await callApp(() => this.config.onAuthExpired?.(), this.limitMs, 'cloudKit')
    }
    catch (e) {
      // The caller needs to hear that auth expired, not that the prompt failed.
      // One that is still open has not failed.
      if (!isTimeout(e)) console.error('[RNCloudSync] onAuthExpired threw.', e)
    }
    // The callback may have signed the user in again.
    await this.current().catch(() => null)
  }

  /** What went wrong with a part of a request, see {@link errorOf}. */
  private async toError(failure: CloudKitFailure, sent: string, serverValue?: string | null): Promise<CloudSyncError> {
    return await this.heard(errorOf(failure, serverValue), sent)
  }

  /** Passes on an error, after seeing to it if it says that the session of the token `sent` is over. */
  private async heard(error: CloudSyncError, sent: string): Promise<CloudSyncError> {
    if (error.code === ErrorCode.AUTH_EXPIRED) await this.handleAuthExpired(sent)
    return error
  }

  /**
   * One request of the operation `pin` stands for. Under another sign-in than
   * that began in nothing is sent. The caller hears that somebody else is there
   * where that can be told, and otherwise that it may try again.
   */
  private async post(pin: CloudKitPin, path: string, body: unknown): Promise<Answered> {
    const session = await pin.session
    const answer = await this.inTurn(async () => {
      const token = await this.tokenIn(session)
      return token == null ? null : await this.exchange(token, path, JSON.stringify(body))
    })
    // Found out after the turn is over, since asking CloudKit who it is takes one as well.
    if (answer == null) throw await this.isStillThere(pin) === false ? anotherUser() : anotherSignIn()
    const { json, token } = answer
    const error = failureIn(answer)
    if (error != null) throw await this.heard(error, token)

    // Not an empty answer: reading it as one reported every key asked for as absent.
    if (json == null)
      throw new CloudSyncError(
        ErrorCode.UNKNOWN,
        '[RNCloudSync] CloudKit returned a response that is not JSON.',
        { provider: 'cloudKit' }
      )

    // Reached and authenticated, which is all the probe would have found out.
    this.reachability = { at: Date.now(), ok: true }
    return { ...json, sent: token }
  }

  /**
   * The token of the sign-in `session`, or null when another one has begun
   * since. What began while nobody was signed in is nobody's, whoever has come
   * meanwhile.
   */
  private async tokenIn(session: number): Promise<string | null> {
    const current = await this.requireSignIn()
    if (session === NOBODY) throw nobodySignedIn()
    return current.session === session ? current.token : null
  }

  /** One round trip. Without a `body` it is a GET. */
  private async exchange(
    token: string,
    path: string,
    body: string | null,
    database: 'private' | 'public' = 'private'
  ): Promise<Exchange> {
    const url
      = `${this.baseUrl(database)}${path}`
        + `?ckAPIToken=${encodeURIComponent(this.config.apiToken)}`
        + `&ckWebAuthToken=${encodeURIComponent(token)}`

    // Started as soon as the headers are in: the token sent is spent by then,
    // even if the body never arrives. Awaited outside the request's time limit,
    // which is not meant for the app's storage.
    let adopting = Promise.resolve(token)
    try {
      const { res, text } = await abortableRequest(
        async (init) => {
          const response = await this.callFetch(url, body == null
            ? { method: 'GET', ...init }
            : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, ...init })
          adopting = this.adoptToken(response, token)
          return { res: response, text: await response.text() }
        },
        this.limitMs,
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

  /**
   * A request about records of the key-value zone. Null when the zone is not
   * there and the request is not one to make it: there is nothing to find.
   *
   * The zone exists once somebody has saved to it, so a save that finds none
   * makes it and goes again. Apple documents `ZONE_NOT_FOUND` and not where in
   * the response it appears, so the root and the records are both read. Should
   * a missing zone ever be told some other way, the first failure of a sign-in
   * that may be about the zone has the server asked, once. Nothing is sent a
   * second time unless the zone was not there, so no write is repeated that
   * may have gone through.
   */
  private async inZone(
    pin: CloudKitPin, path: string, body: Record<string, unknown>, creates = false
  ): Promise<Answered | null> {
    // That one is always there.
    if (pin.defaultZone) return await this.post(pin, path, body)

    const session = await pin.session
    const send = async (): Promise<Answered> => await this.post(pin, path, { ...body, zoneID: KV_ZONE_ID })

    let json: Answered | null = null
    let failure: unknown
    let state: ZoneState
    try {
      json = await send()
      state = zoneStateOf(json.records ?? [], creates)
    }
    catch (e) {
      failure = e
      state = zoneStateOfError(e)
    }
    const asItWas = (): Answered | null => {
      if (json == null) throw failure
      return json
    }

    if (state === 'there') return asItWas()
    if (state === 'unclear') {
      if (this.zoneAsked === session) return asItWas()
      this.zoneAsked = session
      if (await this.hasZone(pin)) return asItWas()
    }

    // The zone is not there.
    if (!creates) return state === 'missing' ? json : null
    await this.createZone(pin)
    return await send()
  }

  /** Whether the key-value zone is there. True as well when the server does not say. */
  private async hasZone(pin: CloudKitPin): Promise<boolean> {
    try {
      const json = await this.post(pin, '/zones/lookup', { zones: [KV_ZONE_ID] })
      return !isAbsent(json.zones?.[0]?.serverErrorCode)
    }
    catch (e) {
      return !(isCloudSyncError(e) && isMissingZone(e.serverErrorCode))
    }
  }

  /** Makes the key-value zone. One that is already there is left as it is. */
  private async createZone(pin: CloudKitPin): Promise<void> {
    try {
      const json = await this.post(pin, '/zones/modify', {
        operations: [{ operationType: 'create', zone: { zoneID: KV_ZONE_ID } }],
      })
      const result = json.zones?.[0]
      if (result?.serverErrorCode != null) throw await this.toError(result, json.sent)
    }
    catch (e) {
      // Another device, or another tab, made it meanwhile.
      if (isCloudSyncError(e) && e.serverErrorCode === 'EXISTS') return
      throw e
    }
  }

  /**
   * The record, or null when there is none: in the key-value zone, or in the
   * default one, where the assets and the availability probe are.
   */
  private async lookupOne(
    pin: CloudKitPin, recordName: string, zoned: boolean
  ): Promise<CloudKitRecordResult | null> {
    const body = { records: [{ recordName }] }
    const json = zoned
      ? await this.inZone(pin, '/records/lookup', body)
      : await this.post(pin, '/records/lookup', body)
    if (json == null) return null

    const record = resultFor(json, recordName)
    if (record.serverErrorCode == null) return record
    // A record that simply is not there is a normal outcome, not a failure.
    // Note the real code is NOT_FOUND - `UNKNOWN_ITEM` is a CloudKit
    // *framework* code and never appears in Web Services responses, so
    // matching on it (as cryptoc did) silently misclassifies every miss.
    if (isAbsent(record.serverErrorCode)) return null
    throw await this.toError(record, json.sent)
  }

  async getRecord(
    recordName: string,
    recordType = RECORD_TYPE_DEFAULT,
    pin = this.begin()
  ): Promise<string | null> {
    return (await this.getRecordWithMeta(recordName, recordType, pin))?.value ?? null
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
    recordType = RECORD_TYPE_DEFAULT,
    pin = this.begin()
  ): Promise<{ value: string; modifiedAt?: number; recordChangeTag?: string } | null> {
    const record = await this.lookupOne(pin, recordName, true)
    if (record == null) return null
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
    recordType = RECORD_TYPE_DEFAULT,
    pin = this.begin()
  ): Promise<(string | null)[]> {
    return (await this.getRecordsWithMeta(recordNames, recordType, pin)).map(r => r?.value ?? null)
  }

  /**
   * {@link getRecords} plus each record's server modification time and change
   * tag - the batch form of {@link getRecordWithMeta}. Free for the same
   * reason: `/records/lookup` returns both whether or not anyone asks.
   */
  async getRecordsWithMeta(
    recordNames: string[],
    recordType = RECORD_TYPE_DEFAULT,
    pin = this.begin()
  ): Promise<({ value: string; modifiedAt?: number; recordChangeTag?: string } | null)[]> {
    if (recordNames.length === 0) return []

    const found = new Map<string, { value: string; modifiedAt?: number; recordChangeTag?: string }>()
    const failures: BatchFailure[] = []

    for (const batch of chunk(recordNames, MAX_BATCH)) {
      const json = await this.inZone(pin, '/records/lookup', {
        records: batch.map(recordName => ({ recordName })),
      })
      // No zone, so none of these is there, nor any of the rest.
      if (json == null) break

      const answered = new Set<string>()
      for (const [i, record] of (json.records ?? []).entries()) {
        // An error may come without the name, and must not pass for "absent".
        const recordName = record.recordName ?? batch[i]
        if (recordName == null) continue
        answered.add(recordName)
        if (record.serverErrorCode != null) {
          // Absent is absent, per record - one missing key must not fail the
          // whole batch the way an atomic *write* legitimately does.
          if (!isAbsent(record.serverErrorCode))
            failures.push({ key: recordName, error: await this.toError(record, json.sent) })
          continue
        }
        const foreign = foreignRecord(record, recordType)
        if (foreign != null) {
          failures.push({ key: recordName, error: foreign })
          continue
        }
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
      for (const recordName of batch)
        if (!answered.has(recordName)) failures.push({ key: recordName, error: noAnswer(recordName) })
    }

    if (failures.length > 0) throw batchError(failures)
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
    recordType = RECORD_TYPE_DEFAULT,
    pin = this.begin()
  ): Promise<void> {
    for (const [recordName, value] of entries) assertValue(recordName, value, 'cloudKit')
    const sized = entries.map(([recordName, value]) => ({
      recordName, value, bytes: assertRecordSize(value, `'${recordName}'`),
    }))

    await this.modifyMany(chunkBySize(sized).map(batch => batch.map(({ recordName, value }) => ({
      operationType: 'forceUpdate',
      record: { recordType, recordName, fields: { [VALUE_FIELD]: { value } } },
    }))), true, pin)
  }

  /** Deletes many records, with the same per-record rules. */
  async deleteRecords(
    recordNames: string[],
    recordType = RECORD_TYPE_DEFAULT,
    pin = this.begin()
  ): Promise<void> {
    await this.modifyMany(chunk(recordNames, MAX_BATCH).map(batch => batch.map(recordName => ({
      operationType: 'forceDelete',
      record: { recordType, recordName },
    }))), false, pin)
  }

  /** `saves` tells a write, which makes the zone it needs, from a delete, which has nothing to remove without one. */
  private async modifyMany(batches: ModifyOperation[][], saves: boolean, pin: CloudKitPin): Promise<void> {
    const failures: BatchFailure[] = []

    for (const [index, operations] of batches.entries()) {
      let json: Answered | null
      try {
        json = await this.inZone(pin, '/records/modify', { atomic: false, operations }, saves)
      }
      catch (e) {
        // Nothing written yet: the whole call failed. Later on, only what is left did.
        if (index === 0 || !isCloudSyncError(e)) throw e
        for (const { record } of batches.slice(index).flat())
          failures.push({ key: record.recordName, error: e })
        break
      }
      // No zone, so nothing to delete, here or in the batches after.
      if (json == null) break

      const answered = new Set<string>()
      for (const [i, result] of (json.records ?? []).entries()) {
        // An error may come without the name of its record.
        const recordName = result.recordName ?? (operations[i] ?? operations[0]).record.recordName
        answered.add(recordName)
        if (result.serverErrorCode == null) continue
        // Deleting something that was never there is the end state the caller
        // asked for.
        if (isAbsent(result.serverErrorCode) && !saves) continue
        failures.push({ key: recordName, error: await this.toError(result, json.sent) })
      }
      for (const { record: { recordName } } of operations)
        if (!answered.has(recordName)) failures.push({ key: recordName, error: noAnswer(recordName) })
    }

    if (failures.length > 0) throw batchError(failures)
  }

  async saveRecord(
    recordName: string,
    value: string,
    recordType = RECORD_TYPE_DEFAULT,
    pin = this.begin()
  ): Promise<void> {
    assertValue(recordName, value, 'cloudKit')
    assertRecordSize(value, 'Value')
    await this.saveFields(pin, recordName, { [VALUE_FIELD]: { value } }, recordType, true)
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
    pin: CloudKitPin,
    recordName: string,
    fields: Record<string, { value: unknown }>,
    recordType: string,
    zoned = false
  ): Promise<void> {
    await this.modifyOne(pin, { operationType: 'forceUpdate', record: { recordType, recordName, fields } }, zoned)
  }

  /** One operation on one record: of the key-value zone, or of the default one, where the assets are. */
  private async modifyOne(pin: CloudKitPin, operation: ModifyOperation, zoned: boolean): Promise<void> {
    const operations = [operation]
    const deletes = operation.operationType === 'forceDelete'
    // `atomic` defaults to true server-side. Setting it explicitly documents the
    // intent and keeps behaviour stable if that default ever changes. Only a
    // zone of the app's own honours it, and one operation is all or nothing by
    // itself, so there it is off: on, it could only change how a failure is told.
    const json = zoned
      ? await this.inZone(pin, '/records/modify', { atomic: false, operations }, !deletes)
      : await this.post(pin, '/records/modify', { atomic: true, operations })
    // No zone, so nothing to delete.
    if (json == null) return

    const result = resultFor(json, operation.record.recordName)
    if (result.serverErrorCode == null) return
    // Deleting something that was never there is a success from the caller's
    // point of view - the desired end state already holds.
    if (deletes && isAbsent(result.serverErrorCode)) return
    const serverValue = result.serverRecord?.fields?.[VALUE_FIELD]?.value
    throw await this.toError(result, json.sent, typeof serverValue === 'string' ? serverValue : null)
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
    recordType = RECORD_TYPE_DEFAULT,
    pin = this.begin()
  ): Promise<void> {
    if (bytes.length > MAX_ASSET_UPLOAD_BYTES)
      throw new CloudSyncError(
        ErrorCode.PAYLOAD_TOO_LARGE,
        `[RNCloudSync] Asset is ${bytes.length} bytes; CloudKit Web Services caps a single asset `
        + `upload at ${MAX_ASSET_UPLOAD_BYTES} bytes. Use the googleDrive provider for larger files `
        + `on Android and web.`,
        { provider: 'cloudKit', limitBytes: MAX_ASSET_UPLOAD_BYTES, actualBytes: bytes.length }
      )

    const uploadUrl = await this.requestAssetUploadUrl(pin, recordType, recordName, fieldName)
    const descriptor = await this.putAssetBytes(uploadUrl, bytes, onProgress)

    await this.saveFields(pin, recordName, {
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
   *
   * Rejects when somebody else has signed in by the time the bytes are here.
   */
  async fetchAsset(
    recordName: string,
    fieldName: string,
    onProgress?: (bytesTransferred: number, bytesTotal: number) => void,
    recordType = RECORD_TYPE_DEFAULT
  ): Promise<Uint8Array | null> {
    const pin = this.begin()
    const bytes = await this.downloadAsset(pin, recordName, fieldName, onProgress, recordType)
    await this.assertStillThere(pin)
    return bytes
  }

  private async downloadAsset(
    pin: CloudKitPin,
    recordName: string,
    fieldName: string,
    onProgress: ((bytesTransferred: number, bytesTotal: number) => void) | undefined,
    recordType: string
  ): Promise<Uint8Array | null> {
    const record = await this.lookupOne(pin, recordName, false)
    if (record == null) return null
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
    pin: CloudKitPin, recordType: string, recordName: string, fieldName: string
  ): Promise<string> {
    const json = await this.post(pin, '/assets/upload', {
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
    const ms = this.limitMs
    let timer: ReturnType<typeof setTimeout> | undefined
    const stop = (): void => clearTimeout(timer)
    const giveUp = (): void => {
      stop()
      reject(timedOut(ms, 'cloudKit'))
      req.abort()
    }
    const reset = (): void => {
      stop()
      if (Number.isFinite(ms)) timer = setTimeout(giveUp, ms)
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
      // React Native on Android refuses to send bytes without a type.
      req.setRequestHeader('Content-Type', 'application/octet-stream')
      const stall = this.watchForStall(req, reject)

      req.upload.onprogress = (e) => {
        stall.reset()
        if (e.lengthComputable) onProgress?.(e.loaded, e.total)
      }

      req.onload = () => {
        stall.stop()
        if (req.status < 200 || req.status >= 300) {
          reject(assetStatusError(req.status))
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
          reject(assetStatusError(req.status))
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
    assertValue(recordName, value, 'cloudKit')
    assertRecordSize(value, 'Value')

    // `update` (rather than `forceUpdate`) is the conditional form: with a
    // change tag present, CloudKit rejects the write if the server's tag has
    // moved on.
    await this.modifyOne(this.begin(), {
      operationType: 'update',
      record: { recordType, recordName, recordChangeTag, fields: { [VALUE_FIELD]: { value } } },
    }, true)
  }

  /** Deletes a record: of the key-value zone, or with `zoned` off of the default one, where the assets are. */
  async deleteRecord(
    recordName: string,
    recordType = RECORD_TYPE_DEFAULT,
    zoned = true,
    pin = this.begin()
  ): Promise<void> {
    await this.modifyOne(pin, { operationType: 'forceDelete', record: { recordType, recordName } }, zoned)
  }

  /**
   * The names of every record of a type in the key-value zone.
   *
   * By a query, which CloudKit refuses for a record type without a queryable
   * index on `recordName`. Nobody has that index until they add it in the
   * CloudKit Console, so a refused query is followed by a walk through the
   * zone's change feed, which needs none.
   */
  async queryRecordNames(recordType = RECORD_TYPE_DEFAULT, pin = this.begin()): Promise<string[]> {
    // The default zone has no change feed to fall back on.
    if (pin.defaultZone) return await this.queriedRecordNames(pin, recordType)
    if (this.unindexed.has(recordType)) return await this.changedRecordNames(pin, recordType)

    let pages = 0
    try {
      return await this.queriedRecordNames(pin, recordType, () => {
        pages += 1
      })
    }
    catch (refusal) {
      if (!isRefusedRequest(refusal)) throw refusal
      let names: string[]
      try {
        names = await this.changedRecordNames(pin, recordType)
      }
      catch (e) {
        // A feed that does not answer as documented leaves the index as the
        // way out, and the query's answer is the one that names it. A failure
        // that is about the network or the account says so itself.
        throw isRetryable(e) || requiresUserAction(e) ? e : refusal
      }
      // Only a refused first page says there is no index.
      if (pages === 0) this.unindexed.add(recordType)
      return names
    }
  }

  private async queriedRecordNames(pin: CloudKitPin, recordType: string, onPage?: () => void): Promise<string[]> {
    const names: string[] = []
    const seenMarkers = new Set<string>()
    let continuationMarker: string | undefined

    // `/records/query` caps a response at 200 records and hands back a
    // continuation marker for the rest. Taking only the first page silently
    // truncated `getAllKeys()`, and `migrate()` is built on `getAllKeys()` - so
    // it showed up as a migration that quietly copied part of the data and
    // reported success.
    do {
      const json: CloudKitResponse = await this.queryPage(pin, {
        query: { recordType },
        resultsLimit: MAX_BATCH,
        // Names only. Without this every page carries every record's full
        // value - up to 200 records of up to 1 MB each - just to read names.
        desiredKeys: [],
        ...(continuationMarker != null ? { continuationMarker } : {}),
      })

      onPage?.()
      for (const record of json.records ?? [])
        if (typeof record.recordName === 'string') names.push(record.recordName)

      continuationMarker = json.continuationMarker
      // A server that repeats a marker would loop forever, and stopping here would leave names out.
      if (continuationMarker != null) {
        if (seenMarkers.has(continuationMarker))
          throw unexpectedAnswer('its query gave the same continuationMarker twice')
        seenMarkers.add(continuationMarker)
      }
    } while (continuationMarker != null)

    return names
  }

  /**
   * The same names, read from the zone's change feed.
   *
   * The feed is the zone's history: it also goes through every record that was
   * removed, so it takes longer than a query in a zone where many were.
   *
   * Anything else than the answer CloudKit documents is an error. Going on
   * without `moreComing` or a new `syncToken` could leave names out, and
   * `migrate()` would then copy part of the data and report success.
   */
  private async changedRecordNames(pin: CloudKitPin, recordType: string): Promise<string[]> {
    const names = new Set<string>()
    const seenTokens = new Set<string>()
    let syncToken: string | undefined

    for (;;) {
      let json: Answered
      try {
        json = await this.post(pin, '/changes/zone', {
          zones: [{
            zoneID: KV_ZONE_ID,
            // Names only, as in the query.
            desiredKeys: [],
            desiredRecordTypes: [recordType],
            ...(syncToken != null ? { syncToken } : {}),
          }],
        })
      }
      catch (e) {
        // The first save makes the zone, so until then there is nothing to list.
        if (isCloudSyncError(e) && isMissingZone(e.serverErrorCode)) return []
        throw e
      }

      const zone = json.zones?.[0]
      if (zone?.serverErrorCode != null) {
        if (isMissingZone(zone.serverErrorCode)) return []
        throw await this.toError(zone, json.sent)
      }
      // A page on which nothing changed may come without `records`. The other
      // two are what says whether this was all of it.
      const { records = [], moreComing, syncToken: next } = zone ?? {}
      if (!Array.isArray(records) || typeof moreComing !== 'boolean' || typeof next !== 'string' || next === '')
        throw unexpectedAnswer('its change feed gave an answer without moreComing or syncToken')

      for (const record of records) {
        if (typeof record.recordName !== 'string') continue
        // A name belongs to one record of the zone, whatever its type. One
        // that does not say its type is listed: leaving it out could hide a key.
        const listed = record.deleted !== true && (record.recordType == null || record.recordType === recordType)
        if (listed) names.add(record.recordName)
        else names.delete(record.recordName)
      }

      if (!moreComing) return [...names]
      // A server that repeats a token would loop forever, and stopping here would leave names out.
      if (seenTokens.has(next)) throw unexpectedAnswer('its change feed gave the same syncToken twice')
      seenTokens.add(next)
      syncToken = next
    }
  }

  /**
   * One page of a query. A record type nobody has saved yet does not exist in
   * the schema, and CloudKit rejects a query for it - which for the caller is
   * simply an empty store, as it is on the native path. So is a zone nobody
   * has saved to yet.
   */
  private async queryPage(pin: CloudKitPin, body: Record<string, unknown>): Promise<CloudKitResponse> {
    try {
      return await this.inZone(pin, '/records/query', body) ?? {}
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
    if (!this.config.apiToken) return false
    let current: SignIn | null
    try {
      current = await this.current()
    }
    catch (e) {
      return await this.isSomebody(e)
    }
    if (current == null) return false

    // The session behind this token has ended, and asking again does not bring
    // it back. A new sign-in comes with another token.
    if (this.isRefused(current.token)) return false

    if (this.reachability != null && isRecent(this.reachability.at, REACHABILITY_TTL_MS))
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
      // Who has just signed in is asked in any case, and an answer shows that
      // they have. It comes first, so that it can be told whose the operations
      // are that yet another sign-in overtakes.
      const isNew = this.config.getAccountId == null && !this.callers.has(session)
      // Null and NOT_FOUND both mean reachable and authenticated. Asked of the
      // default zone, which every account has.
      if (!isNew || await this.callerOf(session) == null)
        await this.lookupOne({ session: Promise.resolve(session) }, AVAILABILITY_PROBE_RECORD, false)
    }
    catch (e) {
      ok = !(isCloudSyncError(e) && SIGNED_OUT_CODES.has(e.code))
    }
    // Somebody signed in meanwhile, so that was about the session before.
    if (session !== this.session) return await this.probe()
    this.reachability = { at: Date.now(), ok }
    return ok
  }

  /** Whether the app has a token to offer that CloudKit has not just refused. No network, and never rejects. */
  async hasAuthToken(): Promise<boolean> {
    try {
      const current = await this.current()
      return current != null && !this.isRefused(current.token)
    }
    catch (e) {
      return await this.isSomebody(e)
    }
  }

  /** {@link hasAuthToken} for the moment an operation began. */
  async wasSignedIn({ account, session }: CloudKitPin): Promise<boolean> {
    let mine: number
    try {
      mine = await session
    }
    catch (e) {
      return await this.isSomebody(e, account)
    }
    if (mine === NOBODY) return false
    return mine !== this.session || this.token == null || !this.isRefused(this.token)
  }

  /**
   * Whether somebody is signed in, or was as an operation began, though the app
   * could not give a token. One it cannot get for now does not mean nobody,
   * unless the app says so.
   */
  private async isSomebody(failure: unknown, account?: Promise<string | null>): Promise<boolean> {
    if (!isRetryable(failure)) return false
    if (this.config.getAccountId == null) return true
    return await (account ?? this.askApp()).then(id => id != null, () => true)
  }

  /** Whether CloudKit refused this token within {@link REFUSED_TOKEN_TTL_MS}. */
  private isRefused(token: string): boolean {
    return this.refused?.token === token && isRecent(this.refused.at, REFUSED_TOKEN_TTL_MS)
  }

  /**
   * Who is signed in, or null when that cannot be told right now: what the app
   * says where it does (see {@link CloudKitRestConfig.getAccountId}), otherwise
   * the user record name CloudKit gives for the token.
   *
   * That is one small request per sign-in, since a sign-in never changes users.
   *
   * With a `pin` it is who was signed in at that moment, see {@link userOf}.
   */
  async getAccountId(pin?: CloudKitPin): Promise<string | null> {
    if (pin != null) return await this.userOf(pin)
    const { account, session } = this.begin()
    if (account != null) return await account

    const mine = await session
    if (mine === NOBODY) return null
    const id = await this.callerOf(mine).catch(() => null)
    if (id == null) return null

    // A sign-in made while the request ran shows when the app is asked for its
    // token again. The answer is then about the user before, and whoever asked
    // would take it for the one signed in now. A `getAuthToken` that fails says
    // nothing about a sign-in.
    return await this.begin().session.catch(() => mine) === mine ? id : null
  }

  /**
   * Whose an operation is, also when somebody else is signed in by now. Null
   * when nobody can say it any more. As long as CloudKit cannot be asked, this
   * rejects like any request.
   */
  private async userOf({ account, session }: CloudKitPin): Promise<string | null> {
    // The app was asked at that moment, and has said all it will.
    if (this.config.getAccountId != null) return await account?.catch(() => null) ?? null
    const mine = await session.catch(() => NOBODY)
    return mine === NOBODY ? null : await this.callerOf(mine)
  }

  /** Whether the user of an operation is the one signed in now. Undefined when that cannot be told. */
  private async isStillThere(pin: CloudKitPin): Promise<boolean | undefined> {
    try {
      const [was, is] = await Promise.all([this.userOf(pin), this.userOf(this.begin())])
      return was == null || is == null ? undefined : was === is
    }
    catch {
      return undefined
    }
  }

  /**
   * For a read that has its answer: rejects when somebody else is signed in by
   * now, whom it is not for. Nobody, or no telling at the moment, is not
   * somebody else.
   */
  async assertStillThere(pin: CloudKitPin): Promise<void> {
    const [mine, now] = await Promise.all([pin.session, this.sessionNow()])
    if (now === NOBODY || now === mine) return
    const isSame = await this.isStillThere(pin)
    if (isSame !== true) throw isSame === false ? anotherUser() : anotherSignIn()
  }

  /** The sign-in of this moment. The app is asked once for all the calls that get their answers together. */
  private sessionNow(): Promise<number> {
    if (this.latest == null) {
      this.latest = this.current().then(current => current?.session ?? NOBODY, () => NOBODY)
      void Promise.resolve().then(() => {
        this.latest = null
      })
    }
    return this.latest
  }

  /** What tells the sign-in of an operation from any other. Rejects when nobody was signed in. */
  async signInOf({ session }: CloudKitPin): Promise<number> {
    const mine = await session
    if (mine === NOBODY) throw nobodySignedIn()
    return mine
  }

  private async askApp(): Promise<string | null> {
    const id: unknown = await callApp(() => this.config.getAccountId!(), this.limitMs, 'cloudKit')
    return typeof id === 'string' && id !== '' ? id : null
  }

  /**
   * The user behind a session, asked once. Null when CloudKit does not say, and
   * a rejection when it could not be asked.
   *
   * Also for one that is over, with the token it had then. A sign-in can end
   * before CloudKit was reached, with writes queued that are that user's.
   */
  private callerOf(session: number): Promise<string | null> {
    const known = this.callers.get(session)
    if (known != null) return known
    if (session !== this.session && !this.ended.has(session)) return Promise.resolve(null)

    const asked = this.askCaller(session)
    // Ask again next time rather than remembering a failure.
    const forget = (): void => void this.callers.delete(session)
    asked.then(id => id ?? forget(), forget)
    this.callers.set(session, asked)
    const [oldest] = this.callers.keys()
    if (this.callers.size > MAX_CALLERS) this.callers.delete(oldest)
    return asked
  }

  /**
   * The user record name behind the token of `session`: `users/caller`, the
   * request Apple's own client opens every session with.
   *
   * A refusal does not sign the user out: a request about records has to find
   * that out for itself.
   */
  private async askCaller(session: number): Promise<string | null> {
    const answer = await this.inTurn(async () => {
      // It may end just as its token is asked for, which leaves the last one here.
      const token = this.ended.get(session) ?? await this.tokenIn(session) ?? this.ended.get(session)
      return token == null ? null : await this.exchange(token, '/users/caller', null, 'public')
    })
    if (answer == null) throw anotherSignIn()
    const error = failureIn(answer)
    // It is busy, which is no answer yet.
    if (error != null && isRetryable(error)) throw error
    // It has answered, and would say the same again to a token that is over.
    this.ended.delete(session)
    const name = error == null ? answer.json?.userRecordName : null
    return typeof name === 'string' && name !== '' ? name : null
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
 * What an answer says about `recordName`.
 *
 * A result naming a *different* record is never taken as this one's: serving
 * it would hand key B's value back as key A's. Only an entry with no
 * `recordName` at all - the shape of a per-record error - may stand in for the
 * requested one.
 */
function resultFor(json: CloudKitResponse, recordName: string): CloudKitRecordResult {
  const records = json.records ?? []
  const record = records.find(r => r.recordName === recordName)
    ?? records.find(r => r.recordName == null)
  if (record == null) throw noAnswer(recordName)
  return record
}

/** What a failure of the app's `getAuthToken` is passed on as. */
function noToken(e: unknown): CloudSyncError {
  if (isCloudSyncError(e)) return normalizeError(e, 'cloudKit')
  const isOffline = isNetworkFailure(e)
  return new CloudSyncError(
    isOffline ? ErrorCode.NETWORK_UNAVAILABLE : ErrorCode.NOT_SIGNED_IN,
    '[RNCloudSync] The app could not get its CloudKit web auth token. '
    + (isOffline ? 'The network is missing.' : 'The user may have to sign in with their Apple ID.'),
    { provider: 'cloudKit', cause: e }
  )
}

function nobodySignedIn(): CloudSyncError {
  return new CloudSyncError(
    ErrorCode.NOT_SIGNED_IN,
    '[RNCloudSync] No CloudKit web auth token. The user must sign in with their '
    + 'Apple ID before the private database can be reached.',
    { provider: 'cloudKit' }
  )
}

/** For an operation that is overtaken by the sign-in of somebody else. */
function anotherUser(): CloudSyncError {
  return cancelled('cloudKit', 'Another user signed in to CloudKit while this was under way, so it was given up.')
}

/** For one that is overtaken by a sign-in that may be the same user's. */
function anotherSignIn(): CloudSyncError {
  return new CloudSyncError(
    ErrorCode.ACCOUNT_UNDETERMINED,
    '[RNCloudSync] Another sign-in to CloudKit began while this was under way, so it was given up.',
    { provider: 'cloudKit' }
  )
}

/**
 * Maps a CloudKit `serverErrorCode` onto the package's shared vocabulary.
 * Codes are from Apple's CloudKit Web Services error reference.
 */
function errorOf(
  { serverErrorCode: code, reason, retryAfter }: CloudKitFailure,
  serverValue?: string | null
): CloudSyncError {
  const message = `[RNCloudSync] CloudKit: ${code ?? 'unknown'}${reason ? ` - ${reason}` : ''}`
  const base = { provider: 'cloudKit', serverErrorCode: code }

  switch (code) {
    case 'AUTHENTICATION_REQUIRED':
    case 'AUTHENTICATION_FAILED':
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

/** What went wrong with a request of the CloudKit API as a whole, if anything. */
function failureIn({ status, ok, json }: Exchange): CloudSyncError | null {
  // Top-level error dict. This is the branch cryptoc's port could never
  // reach - 421 responses carry no `records`, so an error nested-lookup misses
  // it entirely. Check the root BEFORE looking at per-record results.
  if (json?.serverErrorCode != null) return errorOf(json)
  if (ok) return null

  // An HTTP status with no parseable CloudKit error body. Those of the asset host
  // are read by `assetStatusError`: they say nothing about the session.
  const provider = 'cloudKit'
  if (status === 401 || status === 421)
    return new CloudSyncError(
      ErrorCode.AUTH_EXPIRED,
      `[RNCloudSync] CloudKit returned HTTP ${status}; the web auth token is no longer valid.`,
      { provider }
    )
  const isPassing = status === 429 || (status >= 500 && status <= 504 && status !== 501)
  return new CloudSyncError(
    isPassing ? ErrorCode.RATE_LIMITED : ErrorCode.UNKNOWN,
    `[RNCloudSync] CloudKit returned HTTP ${status}.`,
    { provider }
  )
}

/**
 * What a status of the host an asset's bytes go to or come from stands for.
 *
 * It is not the CloudKit API and is sent no token: a 401 or 421 from it is
 * about the single-use URL, so it neither ends the user's session nor asks the
 * app for a sign-in.
 */
function assetStatusError(status: number): CloudSyncError {
  if (status === 429 || (status >= 500 && status <= 504 && status !== 501))
    return new CloudSyncError(
      ErrorCode.RATE_LIMITED,
      `[RNCloudSync] The CloudKit asset server returned HTTP ${status}.`,
      { provider: 'cloudKit', serverErrorCode: `HTTP_${status}` }
    )

  return new CloudSyncError(
    ErrorCode.UNKNOWN,
    `[RNCloudSync] The CloudKit asset server returned HTTP ${status}.`,
    { provider: 'cloudKit', serverErrorCode: `HTTP_${status}` }
  )
}

function isMissingZone(code: string | undefined): boolean {
  return code === 'ZONE_NOT_FOUND' || code === 'USER_DELETED_ZONE'
}

/** A request CloudKit will not run as it is, such as a query on a record type without the index for it. */
function isRefusedRequest(e: unknown): boolean {
  return isCloudSyncError(e) && e.serverErrorCode === 'BAD_REQUEST'
}

function unexpectedAnswer(what: string): CloudSyncError {
  return new CloudSyncError(
    ErrorCode.UNKNOWN,
    `[RNCloudSync] CloudKit could not be listed: ${what}.`,
    { provider: 'cloudKit' }
  )
}

/** Not there: the record, or the whole zone it would be in. */
function isAbsent(code: string | undefined): boolean {
  return code === 'NOT_FOUND' || isMissingZone(code)
}

/**
 * What one failure says about the zone. `saves` is false for a read or a
 * delete, where a record that is not found is an answer like any other.
 */
function zoneStateOfCode(code: string | undefined, saves: boolean): ZoneState {
  if (code == null) return 'there'
  if (isMissingZone(code)) return 'missing'
  if (NOT_ABOUT_THE_ZONE.has(code) || (code === 'NOT_FOUND' && !saves)) return 'there'
  return 'unclear'
}

/** What the records of a response say about the zone: unclear only when all of them failed that way. */
function zoneStateOf(results: CloudKitRecordResult[], saves: boolean): ZoneState {
  const states = results.map(r => zoneStateOfCode(r.serverErrorCode, saves))
  if (states.includes('missing')) return 'missing'
  return states.length > 0 && states.every(state => state === 'unclear') ? 'unclear' : 'there'
}

/** The same for a request that failed as a whole. */
function zoneStateOfError(e: unknown): ZoneState {
  if (!isCloudSyncError(e)) return 'there'
  if (e.serverErrorCode != null) return zoneStateOfCode(e.serverErrorCode, true)
  return e.code === ErrorCode.UNKNOWN ? 'unclear' : 'there'
}

/** CloudKit answers for every record asked about, so silence is a fault, not an absence. */
function noAnswer(recordName: string): CloudSyncError {
  return new CloudSyncError(
    ErrorCode.UNKNOWN,
    `[RNCloudSync] CloudKit's response says nothing about record "${recordName}".`,
    { provider: 'cloudKit' }
  )
}

/**
 * Record names are unique across record types, so a lookup by name can return
 * a record of another type - one another provider (or another app sharing the
 * container) wrote. Reading it as this type would serve foreign data under
 * this key, so a mismatch is an error, as it is on the native path.
 */
function foreignRecord(record: CloudKitRecordResult, recordType: string): CloudSyncError | null {
  if (record.recordType == null || record.recordType === recordType) return null
  return new CloudSyncError(
    ErrorCode.INVALID_KEY,
    `[RNCloudSync] Record "${record.recordName ?? ''}" is a ${record.recordType}, not a ${recordType}.`,
    { provider: 'cloudKit' }
  )
}

function assertRecordType(record: CloudKitRecordResult, recordType: string): void {
  const foreign = foreignRecord(record, recordType)
  if (foreign != null) throw foreign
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
