import { cancelled, CloudSyncError, ErrorCode } from '../errors'
import { CloudKitRestClient, type CloudKitRestConfig, KV_ZONE } from '../internal/cloudKitRest'
import type { OutboxStorage } from '../store'
import type { AccountChangeEvent, CloudProvider, ItemWithMeta } from '../types'

/** The stand-in for the native module and for the parts of React Native that are used. See `jest-mock.js`. */
export const native = (globalThis as unknown as {
  __RNCloudSync: {
    module: Record<string, jest.Mock>
    emit: (name: string, payload: unknown) => void
    setPlatform: (os: string) => void
    setAppState: (state: string) => void
    setTurboModule: (m: unknown) => void
    reset: () => void
  }
}).__RNCloudSync

/** Runs a test for one case after another, each with clean mocks. A failure says for which one. */
export async function each<T>(cases: Record<string, T>, run: (value: T, name: string) => unknown): Promise<void> {
  for (const [name, value] of Object.entries(cases)) {
    native.reset()
    jest.resetAllMocks()
    try {
      await run(value, name)
    }
    catch (e) {
      if (e instanceof Error) e.stack = `With ${name}: ${e.stack}`
      throw e
    }
  }
}

const { setImmediate: afterThisTurn } = globalThis

/**
 * Runs the tests of a file on a clock of their own. It goes on to the next timer
 * as soon as there is nothing else to do. So no test has to wait, and what comes
 * first does not depend on how fast the machine is.
 */
export function onOwnClock(): void {
  let stop!: () => void
  beforeEach(() => {
    let isRunning = true
    stop = () => {
      isRunning = false
    }
    const tick = (): void => {
      if (!isRunning) return
      jest.advanceTimersToNextTimer()
      afterThisTurn(tick)
    }
    jest.useFakeTimers()
    afterThisTurn(tick)
  })
  afterEach(() => {
    stop()
    jest.useRealTimers()
  })
}

/** Storage for the outbox that outlives a store. */
export function disk(): OutboxStorage {
  const map = new Map<string, string>()
  return { getString: key => map.get(key), set: (key, value) => void map.set(key, value) }
}

export const wait = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))

/** Numbers in [0, 1) that are the same for the same seed. */
export function randomFrom(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** What a call fails with. */
export const failureOf = (call: Promise<unknown>): Promise<CloudSyncError> =>
  call.then(() => 'no failure', (e: unknown) => e) as Promise<CloudSyncError>

// Servers for the tests about several users of one device. Each user has storage of their own.

/** The one clock of them all, in seconds: what one has stored later is newer than what another has. */
let clock = 0
export const tick = (): number => {
  clock += 1
  return clock * 1000
}

/** The bytes of a text with one byte to a character, and the text of such bytes. */
export const bytesOf = (text: string): Uint8Array => Uint8Array.from(text, c => c.charCodeAt(0))
export const textOf = (bytes: Uint8Array): string => String.fromCharCode(...bytes)

interface StoredFile {
  id: string
  name: string
  value: string
  version: string
  modifiedTime: string
  size: string
  /** In the trash: listed no longer, but not gone. */
  trashed?: boolean
}

/**
 * A Drive per account: files, listed in pages like the changes to them, uploads
 * in chunks, downloads by range. `owners` says whose each access token is.
 */
export function fakeDrives(owners: Record<string, string>) {
  /** Of each account its files, and in `feed` the number of the last change to each, gone ones included. */
  const drives = new Map<string, { files: Map<string, StoredFile>; feed: Map<string, number> }>()
  const uploads: {
    account: string
    id: string
    name: string
    value: string
    /** What the app wants to hear about the file in the end, which it says at the start. */
    fields: string
    file?: StoredFile
  }[] = []
  const calls: { token: string; call: string; id: string }[] = []
  const lines: string[] = []
  const state = {
    /** Runs before a request is answered, and may hold it. */
    before: null as null | ((call: string, token: string) => Promise<void> | void),
    /** Answers in Drive's place. `through` has Drive do what it was asked, and is what it says to that. */
    answer: null as null | ((call: string, through: () => Response, url: URL) => Promise<Response> | Response),
    /** It is too busy to say whose a token is. */
    namesNobody: false,
    /** Nothing reaches Drive. */
    offline: false,
    /** There is no room for another file, nor for another version of one. */
    full: false,
    /** Files, or changes, to a page. */
    pageSize: 1000,
    /** How many bytes of each chunk an upload keeps. */
    keeps: Infinity,
  }
  const driveOf = (account: string) => {
    let drive = drives.get(account)
    if (drive == null) {
      drive = { files: new Map<string, StoredFile>(), feed: new Map<string, number>() }
      drives.set(account, drive)
    }
    return drive
  }
  const lastChangeOf = (account: string): number => Math.max(0, ...driveOf(account).feed.values())
  const noteChange = (account: string, id: string): void =>
    void driveOf(account).feed.set(id, lastChangeOf(account) + 1)

  const put = (account: string, id: string, name: string, value: string): StoredFile => {
    const modifiedTime = new Date(tick()).toISOString()
    const file = {
      id, name, value, version: String(clock), modifiedTime,
      size: String(value.length),
    }
    driveOf(account).files.set(id, file)
    noteChange(account, id)
    return file
  }
  const seed = (account: string, name: string, value: string): StoredFile =>
    put(account, `${account}-${clock + 1}`, name, value)
  const remove = (account: string, id: string): void => {
    driveOf(account).files.delete(id)
    noteChange(account, id)
  }
  const allOf = (account: string): StoredFile[] => [...driveOf(account).files.values()]
  const fileOf = (account: string, name: string): StoredFile => allOf(account).find(f => f.name === name)!
  const valuesOf = (account: string): Record<string, string> =>
    Object.fromEntries(allOf(account).map(f => [f.name, f.value]))
  /** With every copy, where several files have one name. */
  const filesOf = (account: string): string[] => allOf(account).map(f => `${f.name}=${f.value}`).sort()
  /** What was sent since this was last asked for: a line for each request, without the token. */
  const sent = (): string[] => lines.splice(0)

  const reply = (body: unknown, status = 200, headers: Record<string, string> = {}): Response => {
    const text = typeof body === 'string' ? body : JSON.stringify(body)
    return {
      ok: status < 300,
      status,
      headers: new Headers(headers),
      json: () => Promise.resolve().then(() => JSON.parse(text) as unknown),
      text: () => Promise.resolve(text),
      arrayBuffer: () => Promise.resolve(bytesOf(text).buffer),
    } as unknown as Response
  }

  /** What Drive answers to somebody who is signed in. */
  function handle(account: string, method: string, url: URL, id: string, headers: Headers, body: string): Response {
    const { files, feed } = driveOf(account)
    const { pathname, searchParams: query } = url
    if (pathname.endsWith('/about')) {
      if (state.namesNobody) return reply({}, 500)
      return reply({ user: { permissionId: account }, storageQuota: { usage: '5', limit: '15' } })
    }
    if (pathname.endsWith('/startPageToken')) return reply({ startPageToken: String(lastChangeOf(account)) })
    if (pathname.endsWith('/changes')) {
      const later = [...feed].filter(([, at]) => at > Number(query.get('pageToken'))).sort(([, a], [, b]) => a - b)
      const page = later.slice(0, state.pageSize)
      const changes = page.map(([fileId]) => ({ fileId, removed: !files.has(fileId), file: files.get(fileId) }))
      return reply(later.length > page.length
        ? { changes, nextPageToken: String(page.at(-1)![1]) }
        : { changes, newStartPageToken: String(lastChangeOf(account)) })
    }
    if (query.has('upload_id')) {
      const upload = uploads[Number(query.get('upload_id')) - 1]
      if (upload == null) return reply({}, 404)
      const [, from, total] = /^bytes (\d+|\*)(?:-\d+)?\/(\d+)$/.exec(headers.get('Content-Range') ?? '')!
      if (Number(from) === upload.value.length) upload.value += body.slice(0, state.keeps)
      const { account: owner, name, value } = upload
      // Without a `Range` nothing has arrived.
      if (value.length < Number(total))
        return reply('', 308, value === '' ? {} : { Range: `bytes=0-${value.length - 1}` })
      upload.file ??= upload.id === '' ? seed(owner, name, value) : put(owner, upload.id, name, value)
      const { file } = upload
      return reply(Object.fromEntries(upload.fields.split(',').map(field => [field, file[field as keyof StoredFile]])))
    }
    if (state.full && (method === 'POST' || method === 'PATCH'))
      return reply({ error: { errors: [{ reason: 'storageQuotaExceeded' }] } }, 403)
    const file = files.get(id)
    // Another account's file is not there for this one.
    if (id !== '' && file == null) return reply({}, 404)
    if (query.get('uploadType') === 'resumable') {
      const { name } = file ?? JSON.parse(body) as { name: string }
      uploads.push({ account, id, name, value: '', fields: query.get('fields') ?? 'id,name' })
      const session = `uploadType=resumable&upload_id=${uploads.length}`
      return reply('', 200, { Location: `https://www.googleapis.com/upload/drive/v3/files?${session}` })
    }
    if (file == null && method === 'POST') {
      const boundary = /boundary=(.+)$/.exec(headers.get('Content-Type') ?? '')![1]
      const parts = body.split(`--${boundary}`).map(part => part.slice(part.indexOf('\r\n\r\n') + 4, -2))
      return reply(seed(account, (JSON.parse(parts[1]) as { name: string }).name, parts[2]))
    }
    if (file == null) {
      const names = [...(query.get('q') ?? '').matchAll(/name='((?:\\.|[^'\\])*)'/g)]
        .map(m => m[1].replace(/\\(.)/g, '$1'))
      const found = allOf(account).filter(f => f.trashed !== true && (names.length === 0 || names.includes(f.name)))
      const from = Number(query.get('pageToken') ?? 0)
      const next = from + state.pageSize
      return reply({ files: found.slice(from, next), nextPageToken: next < found.length ? String(next) : undefined })
    }
    if (method === 'DELETE') {
      remove(account, id)
      return reply('', 204)
    }
    if (method === 'PATCH') return reply(put(account, id, file.name, body))
    if (query.get('alt') !== 'media') return reply({ size: file.size, md5Checksum: `md5 of ${file.value}` })
    const range = /^bytes=(\d+)-(\d+)$/.exec(headers.get('Range') ?? '')
    if (range == null) return reply(file.value)
    const from = Number(range[1])
    const part = file.value.slice(from, Number(range[2]) + 1)
    if (part === '') return reply({}, 416)
    return reply(part, 206, { 'Content-Range': `bytes ${from}-${from + part.length - 1}/${file.value.length}` })
  }

  const fetchImpl = (async (raw: string, init: RequestInit) => {
    const url = new URL(raw)
    const method = init.method ?? 'GET'
    const headers = new Headers(init.headers)
    const token = (headers.get('Authorization') ?? '').replace('Bearer ', '')
    const id = decodeURIComponent(/\/files\/([^/?]+)/.exec(url.pathname)?.[1] ?? '')
    const call = `${method} ${url.pathname.split('/').pop()!}`
    const body = typeof init.body === 'string' ? init.body : textOf((init.body ?? []) as unknown as Uint8Array)
    calls.push({ token, call, id })
    lines.push([
      `${method} ${decodeURIComponent(raw).replace('https://www.googleapis.com/', '')}`,
      ...[...headers].filter(([name]) => name !== 'authorization').map(header => header.join(': ')),
      ...(body === '' ? [] : [body]),
    ].join(' | '))
    await state.before?.(call, token)
    await wait(1)
    if (state.offline) throw new TypeError('Network request failed')
    const through = (): Response =>
      owners[token] == null ? reply({}, 401) : handle(owners[token], method, url, id, headers, body)
    return await (state.answer == null ? through() : state.answer(call, through, url))
  }) as unknown as typeof fetch

  return { calls, state, sent, seed, put, remove, fileOf, valuesOf, filesOf, reply, fetchImpl }
}

/**
 * A CloudKit private database per account, behind the REST interface. `owners`
 * says whose each web auth token is. Tokens are not replaced here. A record in
 * the default zone, where the assets are, is not found in the one of the keys.
 */
export function fakeCloudKits(owners: Record<string, string>) {
  const databases = new Map<string, Map<string, { type: string; value: unknown; modified: number }>>()
  const calls: { token: string | null; path: string; names: string[] }[] = []
  const state = {
    /** Runs before a request is answered, and may hold it. */
    before: null as null | ((path: string, token: string | null) => Promise<void> | void),
    /** Nothing reaches CloudKit. */
    offline: false,
    /** There is no room for another record, nor for another version of one. */
    full: false,
    /** It is too busy to say whose a token is. */
    namesNobody: false,
  }
  const databaseOf = (account: string): Map<string, { type: string; value: unknown; modified: number }> => {
    let database = databases.get(account)
    if (database == null) {
      database = new Map()
      databases.set(account, database)
    }
    return database
  }
  const defaultZoneOf = (account: string): string => `${account}, default zone`
  const seed = (account: string, name: string, value: string): void => {
    databaseOf(account).set(name, { type: 'KVBlob', value, modified: tick() })
  }
  /** Of both zones. */
  const valuesOf = (account: string): Record<string, unknown> =>
    Object.fromEntries([account, defaultZoneOf(account)].flatMap(zone => [...databaseOf(zone)])
      .map(([name, { value }]) => [name, value]))

  interface Body {
    zoneID?: object
    records?: { recordName: string }[]
    operations?: {
      operationType: string
      record: { recordName: string; recordType: string; fields?: { value?: { value: unknown } } }
    }[]
  }

  const fetchImpl = (async (raw: string, init: RequestInit) => {
    const url = new URL(raw)
    const token = url.searchParams.get('ckWebAuthToken')
    const path = url.pathname.split('/').slice(-2).join('/')
    const body = (init.body == null ? {} : JSON.parse(init.body as string)) as Body
    const names = [
      ...(body.records ?? []).map(r => r.recordName),
      ...(body.operations ?? []).map(o => o.record.recordName),
    ]
    calls.push({ token, path, names })
    await state.before?.(path, token)
    await wait(1)
    if (state.offline) throw new TypeError('Network request failed')

    const reply = (json: unknown, status = 200): Response => ({
      ok: status < 300,
      status,
      headers: new Headers(),
      text: () => Promise.resolve(JSON.stringify(json)),
    } as unknown as Response)

    const account = token == null ? undefined : owners[token]
    if (account == null) return reply({ serverErrorCode: 'AUTHENTICATION_REQUIRED' }, 421)
    if (path === 'users/caller')
      return state.namesNobody ? reply({ serverErrorCode: 'TRY_AGAIN_LATER' }, 503) : reply({ userRecordName: account })

    const database = databaseOf(body.zoneID == null ? defaultZoneOf(account) : account)
    const recordOf = (recordName: string): object => {
      const stored = database.get(recordName)
      if (stored == null) return { recordName, serverErrorCode: 'NOT_FOUND' }
      return {
        recordName, recordType: stored.type, fields: { value: { value: stored.value } },
        modified: { timestamp: stored.modified },
      }
    }
    if (path === 'records/query') return reply({ records: [...database.keys()].map(recordOf) })
    if (body.operations == null) return reply({ records: names.map(recordOf) })
    return reply({
      records: body.operations.map(({ operationType, record: { recordName, recordType, fields } }) => {
        if (operationType === 'forceDelete') database.delete(recordName)
        else if (state.full) return { recordName, serverErrorCode: 'QUOTA_EXCEEDED' }
        else database.set(recordName, { type: recordType, value: fields?.value?.value, modified: tick() })
        return { recordName }
      }),
    })
  }) as unknown as typeof fetch

  return { calls, state, seed, valuesOf, fetchImpl }
}

/**
 * The CloudKit database of each account, behind the native module. A request is for the account that
 * is on the device when it is made, and takes effect when half of its time is over.
 */
export function fakeICloud() {
  const databases = new Map<string | null, Map<string, string>>()
  /** What was asked for, and about how many records. */
  const requests: string[] = []
  const state = {
    account: 'alice' as string | null,
    /** How long a request takes to get there, and again to come back. */
    delay: () => wait(50),
  }

  const recordsOf = (account: string | null): Map<string, string> => {
    let records = databases.get(account)
    if (records == null) databases.set(account, records = new Map<string, string>())
    return records
  }
  const request = async <T>(what: string, names: string[], run: (records: Map<string, string>) => T) => {
    requests.push(`${what} ${names.length}`)
    const records = recordsOf(state.account)
    await state.delay()
    const answer = run(records)
    await state.delay()
    return answer
  }
  const read = (names: string[]) => request('read', names, records =>
    names.map(key => ({ key, value: records.get(key), modifiedAt: 1 })))
  const save = (names: string[], values: string[]) => request('save', names, (records) => {
    names.forEach((name, i) => records.set(name, values[i]))
    return []
  })
  const remove = (names: string[]) => request('delete', names, (records) => {
    for (const name of names) records.delete(name)
    return []
  })

  const on = native.module
  on.isAvailable.mockResolvedValue(true)
  for (const method of ['getAccountStatus', 'kvGetAccountStatus']) on[method].mockResolvedValue('available')
  for (const method of ['ckGetUserId', 'kvGetAccountId'])
    on[method].mockImplementation(() => Promise.resolve(state.account))
  on.ckGetRecord.mockImplementation(async (_: string, name: string) => (await read([name]))[0].value ?? null)
  on.ckGetRecords.mockImplementation((_: string, names: string[]) => read(names))
  on.ckSaveRecord.mockImplementation((_: string, name: string, value: string) => save([name], [value]))
  on.ckSaveRecords.mockImplementation((_: string, names: string[], values: string[]) => save(names, values))
  on.ckDeleteRecord.mockImplementation((name: string) => remove([name]))
  on.ckDeleteRecords.mockImplementation(remove)

  return {
    state,
    requests,
    /** By key, whichever of the two providers has saved them. */
    valuesOf: (account: string) => Object.fromEntries(
      [...recordsOf(account)].map(([name, value]) => [name.replace('rncs-enc.', ''), value])
    ),
  }
}

/**
 * A provider like iCloud: the account is that of the device, and a change to it is reported. The data of each
 * account is kept apart. `connect()` gives the provider, as the app has it after another start.
 */
export function fakeSystem(name: string) {
  const all: Record<string, Map<string, ItemWithMeta> | undefined> = {}
  const dataOf = (account: string): Map<string, ItemWithMeta> => all[account] ??= new Map<string, ItemWithMeta>()
  const state = { account: null as string | null, offline: false, full: false }
  let last: string | null = null
  let listeners: ((e: AccountChangeEvent) => void)[] = []

  const at = async <T>(run: (mine: Map<string, ItemWithMeta>) => T): Promise<T> => {
    const { account } = state
    if (account == null) throw new CloudSyncError(ErrorCode.NOT_SIGNED_IN, 'nobody')
    await wait(1)
    if (state.account !== account) throw cancelled(name, 'another account')
    if (state.offline) throw new CloudSyncError(ErrorCode.NETWORK_UNAVAILABLE, 'offline')
    return run(dataOf(account))
  }
  const save = (entries: [string, string][]): Promise<void> => at((mine) => {
    if (state.full) throw new CloudSyncError(ErrorCode.QUOTA_EXCEEDED, 'full')
    for (const [key, value] of entries) mine.set(key, { value, modifiedAt: tick() })
  })
  const remove = (keys: string[]): Promise<void> => at((mine) => {
    for (const key of keys) mine.delete(key)
  })
  const connect = (): CloudProvider => {
    listeners = []
    return {
      name,
      isAvailable: () => Promise.resolve(state.account != null),
      getAccountStatus: () => Promise.resolve(state.account == null ? 'noAccount' : 'available'),
      getAccountId: () => Promise.resolve(state.account),
      getItem: key => at(mine => mine.get(key)?.value ?? null),
      getItemWithMeta: key => at(mine => mine.get(key) ?? null),
      multiGet: keys => at(mine => keys.map(key => mine.get(key)?.value ?? null)),
      multiGetWithMeta: keys => at(mine => keys.map(key => mine.get(key) ?? null)),
      getAllKeys: () => at(mine => [...mine.keys()]),
      setItem: (key, value) => save([[key, value]]),
      multiSet: save,
      removeItem: key => remove([key]),
      multiRemove: remove,
      onAccountChange: (listener) => {
        listeners.push(listener)
        return () => void (listeners = listeners.filter(l => l !== listener))
      },
    }
  }
  const signIn = (account: string | null): void => {
    if (account === state.account) return
    const identityChanged = account != null && last != null && account !== last
    state.account = account
    last = account ?? last
    const status = account == null ? 'noAccount' : 'available'
    for (const listener of listeners) listener({ provider: name, status, identityChanged })
  }
  const valuesOf = (account: string): Record<string, string> =>
    Object.fromEntries([...dataOf(account)].map(([key, { value }]) => [key, value]))
  return { state, connect, signIn, valuesOf }
}

/** A request to CloudKit, as its server gets it. */
export interface CloudKitRequest {
  method?: string
  url: string
  headers?: unknown
  body: Record<string, unknown>
  signal?: AbortSignal | null
  /** What follows the name of the database, such as `/records/lookup`. */
  path: string
  token: string | null
  /** The records it is about. */
  names: string[]
}

export interface CloudKitReply {
  status?: number
  json?: unknown
  /** The body, where it is not JSON or does not arrive. */
  text?: string | (() => Promise<string>)
  headers?: Record<string, string>
}

/**
 * A client of CloudKit over REST whose server answers what `answer` says, and cannot be
 * reached where that throws. Where it says nothing, the zone is there without a record in
 * it, and each can be saved.
 */
export function serveCloudKit(
  answer: (request: CloudKitRequest, nth: number) => CloudKitReply | void | Promise<CloudKitReply | void> = () => {},
  config: Partial<CloudKitRestConfig> = {}
) {
  const requests: CloudKitRequest[] = []
  const fetchImpl = (async (url: string, { method, headers, body: raw, signal }: RequestInit) => {
    const { pathname, searchParams } = new URL(url)
    const path = pathname.replace(/.*\/(private|public)/, '')
    const token = searchParams.get('ckWebAuthToken')
    const body = JSON.parse((raw ?? '{}') as string) as CloudKitRequest['body'] & {
      records?: { recordName: string }[]
      operations?: { record?: { recordName: string } }[]
    }
    const records = [...body.records ?? [], ...(body.operations ?? []).flatMap(o => o.record ?? [])]
    const names = records.map(r => r.recordName)
    const request = { method, url, headers, body, signal, path, token, names }
    const reply = await answer(request, requests.push(request) - 1) ?? {}

    // Enough of an answer to a request of any kind.
    const result = path === '/records/lookup' ? { serverErrorCode: 'NOT_FOUND' } : {}
    const json = reply.json ?? {
      records: names.map(recordName => ({ recordName, ...result })),
      zones: [{ zoneID: { zoneName: KV_ZONE }, records: [], syncToken: 's1', moreComing: false }],
      userRecordName: `_${token}`,
      tokens: [{ url: 'https://upload.example/asset' }],
    }
    const { status = 200, text = JSON.stringify(json) } = reply
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers(reply.headers),
      text: () => (typeof text === 'string' ? Promise.resolve(text) : text()),
    } as unknown as Response
  }) as unknown as typeof fetch

  const full: CloudKitRestConfig = {
    containerIdentifier: 'iCloud.test', apiToken: 'api', environment: 'development', getAuthToken: () => 't0',
    fetchImpl, ...config,
  }
  return {
    client: new CloudKitRestClient(full), config: full, requests, paths: () => requests.map(request => request.path),
  }
}
