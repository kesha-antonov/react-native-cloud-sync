import { type CloudSyncError, ErrorCode } from '../errors'
import { READ_CONCURRENCY, WRITE_CONCURRENCY } from '../internal/concurrency'
import { GoogleDriveClient, type GoogleDriveConfig } from '../internal/googleDriveRest'
import { MAX_RETRY_AFTER_MS } from '../internal/records'
import { createGoogleDriveProvider } from '../providers/googleDrive'
import { resolveByModifiedAt, resolveByTimestamp } from '../resolvers'
import { createCloudStore } from '../store'
import type { ResolveFn } from '../types'
import { later } from './device'
import { each, failureOf, fakeDrives, onOwnClock, wait } from './fakes'

/** Keys and values in Google Drive. For files see `googleDriveFiles.test.ts`, for changes `googleDriveSync.test.ts`. */

onOwnClock()

type Client = GoogleDriveClient

function setup(config: Partial<GoogleDriveConfig> = {}) {
  const drives = fakeDrives({ a1: 'alice', a2: 'alice', b1: 'bob' })
  const app = { token: 'a1' }
  const settings = { getAccessToken: () => app.token, fetchImpl: drives.fetchImpl, ...config }
  /** One that knows nothing yet, as after a start of the app. */
  const launch = (): Client => new GoogleDriveClient(settings)
  const storeOf = (resolve?: ResolveFn) => {
    const store = createCloudStore({ providers: ['googleDrive'], resolve })
    store.registerProvider(createGoogleDriveProvider(settings))
    return store
  }
  /** How many requests of each kind there were since the last time. */
  const requests = (): Record<string, number> => {
    const counts: Record<string, number> = {}
    for (const { call, id } of drives.calls.splice(0)) {
      const kind = id === '' ? call : `${call.split(' ')[0]} :id`
      counts[kind] = (counts[kind] ?? 0) + 1
    }
    return counts
  }
  return { drives, app, launch, client: launch(), storeOf, requests }
}

/** The ways to read the key `k`. Those for many ask for `x` as well. */
const READS: Record<string, (client: Client) => Promise<string | null | undefined>> = {
  'getItem': c => c.getItem('k'),
  'getItemWithMeta': async c => (await c.getItemWithMeta('k'))?.value,
  'getItems': async c => (await c.getItems(['k', 'x']))[0],
  'getItemsWithMeta': async c => (await c.getItemsWithMeta(['k', 'x']))[0]?.value,
  'getItem after a listing': async (c) => {
    expect((await c.getAllKeys()).filter(k => k === 'k')).toEqual(['k'])
    return await c.getItem('k')
  },
}

afterEach(() => {
  jest.restoreAllMocks()
})

it('sends every kind of request as Drive documents it', async () => {
  // Half of what it can do throws in React Native before 0.80.
  jest.spyOn(globalThis, 'URLSearchParams').mockImplementation(() => {
    throw new Error('URLSearchParams.set is not implemented')
  })
  const { drives, client } = setup()
  const key = 'a\\b\'s'
  await client.setItem(key, 'one')
  await client.setItem(key, 'two')
  expect(await client.getItem(key)).toBe('two')
  await client.removeItem(key)
  expect(await client.getQuota()).toEqual({ usedBytes: 5, totalBytes: 15 })
  expect(await client.getAccountId()).toBe('alice')
  for (const name of ['x', 'y']) drives.seed('alice', name, 'v')
  drives.state.pageSize = 1
  expect(await client.getAllKeys()).toEqual(['x', 'y'])
  expect(await client.getStartPageToken()).toBe('5')
  expect(await client.pollChanges('3')).toEqual({ names: ['x', 'y'], nextToken: '5' })

  const FIELDS = 'id,name,modifiedTime,version,size'
  const listing = (q: string, page = ''): string =>
    `GET drive/v3/files?spaces=appDataFolder&q=${q}&fields=nextPageToken,files(${FIELDS})&pageSize=1000${page}`
  const named = listing('(name=\'a\\\\b\\\'s\') and trashed=false')
  const changes = (token: string): string =>
    `GET drive/v3/changes?pageToken=${token}&spaces=appDataFolder&includeRemoved=true`
    + '&fields=newStartPageToken,nextPageToken,changes(fileId,removed,file(id,name,trashed,version))&pageSize=1000'
  expect(drives.sent().map(line => line.replace(/rncs-[0-9a-f]{32}/g, 'BOUNDARY'))).toEqual([
    named,
    `POST upload/drive/v3/files?uploadType=multipart&fields=${FIELDS}`
    + ' | content-type: multipart/related; boundary=BOUNDARY'
    + ' | --BOUNDARY\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n'
    + '{"name":"a\\\\b\'s","parents":["appDataFolder"]}\r\n'
    + '--BOUNDARY\r\nContent-Type: application/json\r\n\r\none\r\n--BOUNDARY--',
    `PATCH upload/drive/v3/files/alice-1?uploadType=media&fields=${FIELDS} | content-type: application/json | two`,
    'GET drive/v3/files/alice-1?alt=media',
    named,
    'DELETE drive/v3/files/alice-1',
    'GET drive/v3/about?fields=storageQuota',
    'GET drive/v3/about?fields=user(permissionId)',
    listing('trashed=false'),
    listing('trashed=false', '&pageToken=1'),
    // It takes no `spaces`.
    'GET drive/v3/changes/startPageToken',
    changes('3'),
    changes('4'),
  ])
})

describe('an answer', () => {
  const { UNKNOWN, AUTH_EXPIRED, QUOTA_EXCEEDED, RATE_LIMITED, ACCOUNT_RESTRICTED, CONTAINER_MISCONFIGURED } = ErrorCode

  it('that is a refusal says why, and only asks for a sign-in where that helps', async () => {
    const cases: [status: number, reason: unknown, wait: string | null, e: Partial<CloudSyncError>, asks?: true][] = [
      [401, 'authError', null, { code: AUTH_EXPIRED }, true],
      [403, 'insufficientPermissions', null,
        { code: AUTH_EXPIRED, serverErrorCode: 'insufficientPermissions' }, true],
      [403, undefined, null, { code: AUTH_EXPIRED, serverErrorCode: undefined }, true],
      // Whatever a proxy put there does not end up in messages and logs.
      [403, '<b>go to http://evil.example</b>', null, { code: AUTH_EXPIRED, serverErrorCode: undefined }, true],
      [403, { a: 1 }, null, { code: AUTH_EXPIRED, serverErrorCode: undefined }, true],
      [403, 'storageQuotaExceeded', null, { code: QUOTA_EXCEEDED }],
      [403, 'userRateLimitExceeded', '7', { code: RATE_LIMITED, retryAfterMs: 7000 }],
      [403, 'rateLimitExceeded', null, { code: RATE_LIMITED, retryAfterMs: undefined }],
      [403, 'domainPolicy', null, { code: ACCOUNT_RESTRICTED, serverErrorCode: 'domainPolicy' }],
      [403, 'accessNotConfigured', null, { code: CONTAINER_MISCONFIGURED, serverErrorCode: 'accessNotConfigured' }],
      [403, 'cannotDownloadAbusiveFile', null, { code: UNKNOWN, serverErrorCode: 'cannotDownloadAbusiveFile' }],
      [400, undefined, null, { code: UNKNOWN, serverErrorCode: 'HTTP_400' }],
      // Without a hint there is none, which is not the same as none to wait for.
      [429, undefined, null, { code: RATE_LIMITED, retryAfterMs: undefined }],
      [429, undefined, '999999999', { code: RATE_LIMITED, retryAfterMs: MAX_RETRY_AFTER_MS }],
      [429, undefined, 'Wed, 21 Oct 2026 07:28:00 GMT', { code: RATE_LIMITED, retryAfterMs: undefined }],
      [503, undefined, '-30', { code: RATE_LIMITED, retryAfterMs: 0, serverErrorCode: 'HTTP_503' }],
      ...[408, 500, 502, 504].map((status): [number, undefined, null, Partial<CloudSyncError>] =>
        [status, undefined, null, { code: RATE_LIMITED, serverErrorCode: `HTTP_${status}` }]),
    ]
    for (const [status, reason, retryAfter, expected, asks] of cases) {
      const onAuthExpired = jest.fn()
      const { drives, client } = setup({ onAuthExpired })
      const headers: Record<string, string> = retryAfter == null ? {} : { 'Retry-After': retryAfter }
      drives.state.answer = () => drives.reply({ error: { errors: [{ reason }] } }, status, headers)
      const e = await failureOf(client.getAllKeys())
      expect(e).toMatchObject(expected)
      expect(e.message).not.toContain('evil')
      expect([status, reason, onAuthExpired.mock.calls.length]).toEqual([status, reason, asks ? 1 : 0])
    }
  })

  it('that is no JSON is a failure, but not of a write that has gone through', async () => {
    const { drives, client } = setup()
    drives.state.answer = (call, through) => {
      const answer = through()
      return call.startsWith('GET') ? answer : drives.reply('<html>')
    }
    await client.setItem('k', 'one')
    await client.setItem('k', 'two')
    expect(drives.filesOf('alice')).toEqual(['k=two'])
    drives.state.answer = () => drives.reply('<html>')
    expect(await failureOf(client.getAllKeys())).toMatchObject({ code: UNKNOWN, provider: 'googleDrive' })
    // This one is a listing of nothing.
    drives.state.answer = () => drives.reply({})
    expect(await client.getItem('none')).toBeNull()
  })

  it('whose body never arrives is given up on after a minute, and the request aborted', async () => {
    const answer = Object.assign(setup().drives.reply({}), { json: () => new Promise(() => undefined) })
    const fetchImpl = jest.fn<Promise<Response>, Parameters<typeof fetch>>(() => Promise.resolve(answer))
    const failure = failureOf(setup({ fetchImpl }).client.getItem('k'))
    await wait(60_000)
    expect((await failure).code).toBe(ErrorCode.TIMEOUT)
    expect(fetchImpl.mock.calls[0][1]?.signal?.aborted).toBe(true)
  })
})

it('a listing that names a page it has been read from already is given up on', async () => {
  const { drives, client } = setup()
  drives.state.answer = () => drives.reply({ nextPageToken: 'p1' })
  for (const call of [client.getAllKeys(), client.getItem('k'), client.pollChanges('p0')])
    expect((await failureOf(call)).code).toBe(ErrorCode.UNKNOWN)
})

it('a read is not answered when somebody else has signed in by then', async () => {
  await each({
    ...READS, getAllKeys: (c: Client) => c.getAllKeys(), getQuota: (c: Client) => c.getQuota(),
  }, async (read: (client: Client) => Promise<unknown>) => {
    const { drives, app, launch } = setup()
    for (const key of ['k', 'x']) drives.seed('alice', key, 'v')
    const answer = await read(launch())
    const last = drives.calls.length
    for (const token of ['a2', 'b1']) {
      app.token = 'a1'
      drives.calls.length = 0
      drives.state.before = () => {
        if (drives.calls.length === last) app.token = token
      }
      const outcome = await read(launch()).catch((e: CloudSyncError) => e.code)
      expect([token, outcome]).toEqual([token, token === 'a2' ? answer : ErrorCode.CANCELLED])
    }
  })
})

describe('several files with one name', () => {
  it('stand for the newest of them, in whatever order they are listed', async () => {
    const copies = [
      { id: 'a', value: 'without a time', modifiedTime: undefined },
      { id: 'b', value: 'older', modifiedTime: '2026-01-01T00:00:00.000Z' },
      { id: 'd', value: 'as new', modifiedTime: '2026-02-01T00:00:00.000Z' },
      { id: 'c', value: 'newest', modifiedTime: '2026-02-01T00:00:00.000Z' },
    ]
    for (let first = 0; first < copies.length; first += 1)
      await each(READS, async (read) => {
        const { drives, client } = setup()
        for (const { id, value, modifiedTime } of [...copies.slice(first), ...copies.slice(0, first)])
          Object.assign(drives.put('alice', id, 'k', value), { modifiedTime })
        // Of two as new it is the lower id, so that every device settles on the same.
        expect(await read(client)).toBe('newest')
        expect(drives.calls.map(c => c.call)).toEqual(['GET files', 'GET c'])
      })
  })

  it('are a conflict where the app has asked for it, of that key alone', async () => {
    const conflict = { code: ErrorCode.CONFLICT, serverErrorCode: 'DUPLICATE_NAME' }
    await each(READS, async (read, name) => {
      const { drives, client } = setup({ onDuplicateName: 'error' })
      for (const [key, value] of [['k', 'one'], ['k', 'two'], ['x', '1']]) drives.seed('alice', key, value)
      const e = await failureOf(read(client))
      expect(e).toMatchObject(conflict)
      if (name.startsWith('getItems')) expect(e.failures?.map(f => f.key)).toEqual(['k'])
    })
    const { drives, client } = setup({ onDuplicateName: 'error' })
    drives.seed('alice', 'k', 'one')
    expect(await client.getItem('k')).toBe('one')
    drives.seed('alice', 'k', 'two')
    // The listing shows that the file known so far is not the only one.
    await client.getAllKeys()
    expect(await failureOf(client.getItem('k'))).toMatchObject(conflict)
  })

  it('are all removed, also one that is not listed yet', async () => {
    const removals: Record<string, (client: Client) => Promise<void>> = {
      removeItem: c => c.removeItem('k'), removeItems: c => c.removeItems(['k', 'x']),
    }
    await each(removals, async (remove) => {
      const { drives, client } = setup()
      for (const value of ['older', 'newer']) drives.seed('alice', 'k', value)
      await remove(client)
      expect(drives.filesOf('alice')).toEqual([])

      await client.setItem('k', 'mine')
      drives.state.answer = (call, through) => call === 'GET files' ? drives.reply({ files: [] }) : through()
      await remove(client)
      expect(drives.filesOf('alice')).toEqual([])
      expect(await client.getItem('k')).toBeNull()
    })
  })

  it('are removed with the newest last, so a removal that fails half way leaves the value as it was', async () => {
    await each({ removeItem: 'k', removeItems: ['k', 'x'] }, async (which) => {
      const { drives, client, launch } = setup()
      const { id } = drives.seed('alice', 'k', '')
      drives.seed('alice', 'k', 'older')
      drives.put('alice', id, 'k', 'newest')
      let removed = 0
      drives.state.answer = (call, through) => {
        if (call.startsWith('DELETE')) removed += 1
        return removed === 2 ? drives.reply({}, 400) : through()
      }
      const removal = typeof which === 'string' ? client.removeItem(which) : client.removeItems(which)
      expect((await failureOf(removal)).code).toBe(ErrorCode.UNKNOWN)
      drives.state.answer = null
      expect(await launch().getItem('k')).toBe('newest')
    })
  })

  it('come from another device within minutes, and are found by a read and by a write', async () => {
    const MINUTE = 60_000
    await each({ read: false, write: true }, async (isWrite) => {
      const { drives, client } = setup()
      await client.setItem('k', 'mine')
      drives.seed('alice', 'k', 'theirs')
      await wait(4 * MINUTE)
      // An update of the file does not say that it is still the only one.
      await client.setItem('k', 'mine again')
      expect(await client.getItem('k')).toBe('mine again')

      const theirs = drives.seed('alice', 'k', 'theirs again')
      await wait(2 * MINUTE)
      if (isWrite) await client.setItem('k', 'for both')
      expect(await client.getItem('k')).toBe(isWrite ? 'for both' : 'theirs again')
      expect(drives.calls.at(-1)).toMatchObject({ call: `GET ${theirs.id}` })
      // Also when the clock of the device was set back meanwhile.
      drives.seed('alice', 'k', 'theirs once more')
      expect(await later(-MINUTE, () => client.getItem('k'))).toBe('theirs once more')
    })
  })
})

it('two writes of a new key at once make one file with the later value, also when the first fails', async () => {
  await each({ 'both go through': false, 'the first is refused': true }, async (refused) => {
    const { drives, client } = setup()
    let writes = 0
    drives.state.answer = (call, through) => {
      if (!call.startsWith('POST')) return through()
      writes += 1
      return refused && writes === 1 ? drives.reply({}, 400) : through()
    }
    const outcomes = await Promise.allSettled([client.setItem('k', 'first'), client.setItem('k', 'second')])
    expect(outcomes.map(o => o.status)).toEqual([refused ? 'rejected' : 'fulfilled', 'fulfilled'])
    expect(drives.filesOf('alice')).toEqual(['k=second'])
  })
})

it('a value cannot end the part of the request it stands in', async () => {
  // Without a source of good random numbers the boundary can be guessed.
  jest.replaceProperty(globalThis, 'crypto', undefined as unknown as Crypto)
  let n = 0
  jest.spyOn(Math, 'random').mockImplementation(() => (n++ < 4 ? 0.5 : 0.25))
  const guessed = `--rncs-${(0.5).toString(36).slice(2).repeat(4)}`
  const value = `x\r\n${guessed}\r\nContent-Type: text/plain\r\n\r\ninjected\r\n${guessed}--`
  const { drives, client } = setup()
  await client.setItem('k', value)
  expect(drives.valuesOf('alice')).toEqual({ k: value })
})

it('a value comes with the time and version it was listed with, and never with those of a later write', async () => {
  const { drives, client } = setup()
  const metaOf = (value: string) => {
    const { modifiedTime, version } = drives.fileOf('alice', 'k')
    return { value, modifiedAt: Date.parse(modifiedTime), version }
  }
  drives.seed('alice', 'k', 'one')
  expect(await client.getItemWithMeta('k')).toEqual(metaOf('one'))
  drives.put('alice', drives.fileOf('alice', 'k').id, 'k', 'two')
  expect(await client.getItemsWithMeta(['k', 'none'])).toEqual([metaOf('two'), null])

  const before = metaOf('two')
  const writes: Promise<void>[] = []
  drives.state.answer = (call, through) => {
    const answer = through()
    // The content is on its way when a write goes through.
    if (call !== 'GET files' && writes.length === 0) writes.push(client.setItem('k', 'three'))
    return answer
  }
  expect(await client.getItemWithMeta('k')).toEqual(before)
  await Promise.all(writes)
  Object.assign(drives.fileOf('alice', 'k'), { modifiedTime: undefined })
  expect(await client.getItemWithMeta('k')).toEqual({ value: 'three', version: metaOf('three').version })
})

it('a value is only read into memory up to a size, the listed one or else the announced one', async () => {
  await each(READS, async (read) => {
    const { drives, client, launch } = setup({ maxValueBytes: 4 })
    const small = drives.seed('alice', 'k', 'fits')
    expect(await read(client)).toBe('fits')
    drives.calls.length = 0
    await client.getItem('k')
    expect(drives.calls.map(c => c.call)).toEqual([`GET ${small.id}`])

    drives.remove('alice', small.id)
    const large = drives.seed('alice', 'k', 'larger')
    const tooLarge = { code: ErrorCode.PAYLOAD_TOO_LARGE, limitBytes: 4, actualBytes: 6 }
    for (const c of [client, launch()]) {
      drives.calls.length = 0
      expect(await failureOf(read(c))).toMatchObject(tooLarge)
      // It is remembered, so nothing has to be asked for that again.
      expect(await failureOf(c.getItem('k'))).toMatchObject(tooLarge)
    }
    expect(drives.calls.map(c => c.call)).toEqual(['GET files'])
    expect(drives.sent().filter(line => line.includes(large.id))).toEqual([])
  })

  const LIMIT = 64 * 1024 * 1024
  const { drives, client } = setup()
  Object.assign(drives.seed('alice', 'k', 'v'), { size: undefined })
  const text = jest.fn().mockResolvedValue('v')
  let length = LIMIT
  drives.state.answer = (call, through) => call === 'GET files'
    ? through()
    : Object.assign(drives.reply('', 200, { 'Content-Length': String(length) }), { text })
  expect(await client.getItem('k')).toBe('v')
  length += 1
  expect(await failureOf(client.getItem('k'))).toMatchObject({ limitBytes: LIMIT, actualBytes: length })
  // The second body was left alone.
  expect(text).toHaveBeenCalledTimes(1)
})

describe('many keys', () => {
  // One more than a listing asks for.
  const KEYS = Array.from({ length: 51 }, (_, i) => `k${i}`)
  const VALUES = KEYS.map(k => `of ${k}`)
  const ENTRIES = KEYS.map((k, i): [string, string] => [k, VALUES[i]])

  /** What a piece of work takes: how many requests of each kind, and how many of them at a time. */
  function meter({ drives, requests }: ReturnType<typeof setup>) {
    const traffic = { now: 0, most: 0 }
    drives.state.before = () => {
      traffic.now += 1
      traffic.most = Math.max(traffic.most, traffic.now)
    }
    drives.state.answer = (_, through) => {
      traffic.now -= 1
      return through()
    }
    return async (work: Promise<unknown>): Promise<Record<string, number>> => {
      traffic.most = 0
      await work
      return { ...requests(), atOnce: traffic.most }
    }
  }

  it('in one call are looked up together, and then sent a few at a time', async () => {
    const all = setup()
    const { drives, client, launch, requests } = all
    const costOf = meter(all)
    expect(await costOf(client.setItems(ENTRIES)))
      .toEqual({ 'GET files': 2, 'POST files': 51, 'atOnce': WRITE_CONCURRENCY })
    expect(drives.valuesOf('alice')).toEqual(Object.fromEntries(ENTRIES))
    expect(await costOf(client.setItems(ENTRIES))).toEqual({ 'PATCH :id': 51, 'atOnce': WRITE_CONCURRENCY })

    const other = launch()
    const read = other.getItems([...KEYS, 'none', 'k0'])
    expect(await costOf(read)).toEqual({ 'GET files': 2, 'GET :id': 51, 'atOnce': READ_CONCURRENCY })
    expect(await read).toEqual([...VALUES, null, 'of k0'])
    expect(await costOf(client.getItemsWithMeta(KEYS))).toMatchObject({ 'GET files': 2, 'GET :id': 51 })
    expect(await costOf(client.removeItems([...KEYS, 'k0']))).toMatchObject({ 'GET files': 2, 'DELETE :id': 51 })
    expect(drives.filesOf('alice')).toEqual([])
    await client.getItemsWithMeta([])
    expect(requests()).toEqual({})
  })

  it('in as many calls are looked up together as well', async () => {
    await each({ 'without times': undefined, 'with times': resolveByModifiedAt() }, async (resolve) => {
      const all = setup()
      const { drives, storeOf, requests } = all
      const costOf = meter(all)
      const store = storeOf(resolve)
      const save = () => Promise.all(ENTRIES.map(([k, v]) => store.setItem(k, v)))
      const atOnce = WRITE_CONCURRENCY
      expect(await costOf(save())).toMatchObject({ 'GET files': 2, 'POST files': 51, atOnce })
      expect(await costOf(save())).toEqual({ 'PATCH :id': 51, atOnce })
      const next = storeOf(resolve)
      expect(await Promise.all([...KEYS, 'none'].map(k => next.getItem(k)))).toEqual([...VALUES, null])
      expect(requests()).toMatchObject({ 'GET files': 2, 'GET :id': 51 })
      expect(await costOf(Promise.all(KEYS.map(k => store.removeItem(k)))))
        .toMatchObject({ 'GET files': 2, 'DELETE :id': 51, atOnce })
      expect(drives.filesOf('alice')).toEqual([])
    })
  })

  it('in as many calls wait for one another, but not for long where one hangs', async () => {
    const { drives, client } = setup()
    const started: number[] = []
    const since = Date.now()
    drives.state.answer = async (call, through) => {
      if (!call.startsWith('POST')) return through()
      started.push(Math.round((Date.now() - since) / 1000))
      // The first three hang, and those after them take two seconds each.
      await (started.length <= WRITE_CONCURRENCY ? new Promise(() => undefined) : wait(2000))
      return through()
    }
    const { TIMEOUT } = ErrorCode
    const saves = KEYS.slice(0, 8).map(k => client.setItem(k, 'v').then(() => 'done', (e: CloudSyncError) => e.code))
    expect(await Promise.all(saves)).toEqual([TIMEOUT, TIMEOUT, TIMEOUT, 'done', 'done', 'done', 'done', 'done'])
    expect(started).toEqual([0, 0, 0, 5, 7, 9, 11, 13])
  })

  it('are looked up apart for two users, and one name Drive refuses does not fail the others', async () => {
    const { drives, app, client, launch } = setup()
    for (const user of ['alice', 'bob']) for (const k of ['a', 'odd', 'b']) drives.seed(user, k, `${k} of ${user}`)
    let bobs: Promise<string | null> | undefined
    // Bob signs in while a listing for Alice is on its way.
    drives.state.before = () => {
      app.token = 'b1'
      bobs ??= client.getItem('b')
    }
    expect((await failureOf(client.getItem('a'))).code).toBe(ErrorCode.CANCELLED)
    expect([await client.getItem('a'), await bobs]).toEqual(['a of bob', 'b of bob'])
    // What it found is not for him.
    expect(drives.calls.filter(({ token, id }) => token === 'b1' && id.startsWith('alice'))).toEqual([])

    drives.state.answer = (_, through, url) =>
      url.searchParams.get('q')?.includes('odd') ? drives.reply({}, 400) : through()
    const other = launch()
    const reads = await Promise.allSettled(['a', 'odd', 'b'].map(k => other.getItem(k)))
    expect(reads.map(r => r.status === 'fulfilled' ? r.value : 'refused')).toEqual(['a of bob', 'refused', 'b of bob'])
  })

  it('that failed are named, and the rest is done', async () => {
    const batches: Record<string, { run: (client: Client) => Promise<unknown>; left: string[] }> = {
      getItems: { run: c => c.getItems(['a', 'b', 'c']), left: ['a=1', 'b=1', 'c=1'] },
      getItemsWithMeta: { run: c => c.getItemsWithMeta(['a', 'b', 'c']), left: ['a=1', 'b=1', 'c=1'] },
      setItems: { run: c => c.setItems([['a', '2'], ['b', '2'], ['c', '2']]), left: ['a=2', 'b=1', 'c=2'] },
      removeItems: { run: c => c.removeItems(['a', 'b', 'c']), left: ['b=1'] },
    }
    await each(batches, async ({ run, left }) => {
      const { drives, client } = setup()
      const [, b] = ['a', 'b', 'c'].map(name => drives.seed('alice', name, '1'))
      drives.state.answer = (call, through) => call.endsWith(b.id) ? drives.reply({}, 400) : through()
      const e = await failureOf(run(client))
      expect(e.failures?.map(f => [f.key, f.error.serverErrorCode])).toEqual([['b', 'HTTP_400']])
      expect(drives.filesOf('alice')).toEqual(left)

      // None of them is to blame when it is the listing that fails.
      client.clearCache()
      drives.state.answer = () => drives.reply({}, 400)
      expect(await failureOf(run(client))).toMatchObject({ code: ErrorCode.UNKNOWN, failures: undefined })
    })
  })

  it('are looked up in more requests when they are long, as a server does not take a URL of any length', async () => {
    const { drives, client, launch } = setup()
    const names = Array.from({ length: 50 }, (_, i) => 'ж'.repeat(i % 2 === 0 ? 100 : 1) + i)
    let longest = 0
    drives.state.answer = (_, through, url) => {
      longest = Math.max(longest, url.href.length)
      return through()
    }
    await client.setItems(names.map(name => [name, `of ${name}`]))
    expect(await launch().getItems(names)).toEqual(names.map(name => `of ${name}`))
    expect(longest).toBeLessThan(8000)
  })

  it('are not sent any further when that makes no sense, and each of them is named', async () => {
    type Drives = ReturnType<typeof fakeDrives>
    const { RATE_LIMITED, NETWORK_UNAVAILABLE, TIMEOUT, QUOTA_EXCEEDED } = ErrorCode
    interface Case {
      /** Null for what it would say anyway. */
      says: (drives: Drives, nth: number) => Response | Promise<Response> | null
      sent: number
      codes: Record<string, number>
    }
    await each<Case>({
      'it is too much': { says: ({ reply }) => reply({}, 429), sent: WRITE_CONCURRENCY, codes: { [RATE_LIMITED]: 51 } },
      'the network is gone': {
        says: () => Promise.reject(new TypeError('Network request failed')),
        sent: 2 * WRITE_CONCURRENCY, codes: { [NETWORK_UNAVAILABLE]: 51 },
      },
      // Those that were not sent have surely not arrived, which cannot be said of the others.
      'nothing is answered': {
        says: () => new Promise(() => undefined),
        sent: 2 * WRITE_CONCURRENCY, codes: { [TIMEOUT]: 6, [NETWORK_UNAVAILABLE]: 45 },
      },
      'every third gets through': {
        says: ({ reply }, nth) => nth % 3 === 0 ? null : reply({}, 401),
        sent: 51, codes: { [ErrorCode.AUTH_EXPIRED]: 34 },
      },
      // There may be for the next.
      'there is no room for it': {
        says: ({ reply }) => reply({ error: { errors: [{ reason: 'storageQuotaExceeded' }] } }, 403),
        sent: 51, codes: { [QUOTA_EXCEEDED]: 51 },
      },
    }, async ({ says, sent, codes }) => {
      const { drives, client, requests } = setup()
      let writes = 0
      drives.state.answer = (call, through) => {
        if (!call.startsWith('POST')) return through()
        writes += 1
        return says(drives, writes) ?? through()
      }
      const { failures = [] } = await failureOf(client.setItems(ENTRIES))
      expect(requests()['POST files']).toBe(sent)
      const counts: Record<string, number> = {}
      for (const { error } of failures) counts[error.code] = (counts[error.code] ?? 0) + 1
      expect(counts).toEqual(codes)
      const stored = Object.keys(drives.valuesOf('alice'))
      expect([...failures.map(f => f.key), ...stored].sort()).toEqual([...KEYS].sort())
    })
  })
})

it('reading a key again is one request, and two where the resolver goes by the time', async () => {
  await each({ 'the values': resolveByTimestamp('at'), 'the time': resolveByModifiedAt() }, async (resolve, by) => {
    const { drives, storeOf, requests } = setup()
    const store = storeOf(resolve)
    drives.seed('alice', 'k', '{"at":1}')
    await store.getItem('k')
    requests()
    expect(await store.getItem('k')).toBe('{"at":1}')
    expect(requests()).toEqual(by === 'the time' ? { 'GET files': 1, 'GET :id': 1 } : { 'GET :id': 1 })
  })
})
