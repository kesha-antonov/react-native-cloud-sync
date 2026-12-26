import { type CloudSyncError, ErrorCode } from '../errors'
import { type CloudKitRestClient, KV_ZONE } from '../internal/cloudKitRest'
import { type CloudKitReply, each, failureOf, onOwnClock, serveCloudKit, wait } from './fakes'

onOwnClock()

type Call = (client: CloudKitRestClient) => Promise<unknown>

const MIB = 1024 * 1024
const ZONE = { zoneName: KV_ZONE }
const NO_ZONE = { serverErrorCode: 'ZONE_NOT_FOUND', reason: 'Zone does not exist' }
const BUSY = { serverErrorCode: 'THROTTLED', reason: 'slow down', retryAfter: 7 }
/** A failure that does not say what it is about. */
const ODD = { serverErrorCode: 'BAD_REQUEST', reason: 'unexpected' }
const MANY = Array.from({ length: 450 }, (_, i) => `k${i}`)

const record = (recordName: string, value: string) =>
  ({ recordName, recordType: 'KVBlob', fields: { value: { value } } })

/** One result for each record a request is about. */
const results = (names: string[], result: object): CloudKitReply =>
  ({ json: { records: names.map(recordName => ({ recordName, ...result })) } })

const failure = async (work: Promise<unknown>): Promise<CloudSyncError> => {
  const error = await failureOf(work)
  expect(error).toMatchObject({ provider: 'cloudKit' })
  return error
}

const failed = async (work: Promise<unknown>): Promise<[string, string][] | undefined> =>
  (await failure(work)).failures?.map(({ key, error }) => [key, error.code])

describe('a request', () => {
  it('is sent as CloudKit documents it', async () => {
    const { client, requests } = serveCloudKit(undefined, {
      containerIdentifier: 'iCloud.com.example', environment: 'production', apiToken: 'api+1',
      getAuthToken: () => 'web/2=',
    })
    const url = (path: string): string => 'https://api.apple-cloudkit.com/database/1/iCloud.com.example/production'
      + `${path}?ckAPIToken=api%2B1&ckWebAuthToken=web%2F2%3D`
    const [a, b] = [record('a', '1'), record('b', '2')]
    const [goneA, goneB] = [a, b].map(({ recordName, recordType }) => ({ recordName, recordType }))
    // Not atomic: one bad record must not discard the other 199.
    const modify = (operationType: string, ...records: object[]) =>
      ({ zoneID: ZONE, atomic: false, operations: records.map(r => ({ operationType, record: r })) })
    // Who that is comes first, and shows that somebody is signed in.
    expect(await client.isReachable()).toBe(true)
    expect(requests).toMatchObject([{ method: 'GET', url: url('/public/users/caller'), headers: undefined, body: {} }])
    client.clearCache()
    const sent: [Call, string, object][] = [
      // After that it is asked of the default zone, which every account has.
      [c => c.isReachable(), '/records/lookup', { records: [{ recordName: 'rncs-availability-probe' }] }],
      [c => c.getRecord('a'), '/records/lookup', { zoneID: ZONE, records: [{ recordName: 'a' }] }],
      [c => c.getRecords(['a', 'b']), '/records/lookup',
        { zoneID: ZONE, records: [{ recordName: 'a' }, { recordName: 'b' }] }],
      [c => c.saveRecord('a', '1'), '/records/modify', modify('forceUpdate', a)],
      [c => c.saveRecords([['a', '1'], ['b', '2']]), '/records/modify', modify('forceUpdate', a, b)],
      // `update` with a tag is what CloudKit refuses when the record has changed since.
      [c => c.saveRecordIfUnchanged('a', '1', 'tag'), '/records/modify',
        modify('update', { ...a, recordChangeTag: 'tag' })],
      [c => c.deleteRecord('a'), '/records/modify', modify('forceDelete', goneA)],
      [c => c.deleteRecords(['a', 'b']), '/records/modify', modify('forceDelete', goneA, goneB)],
      // Names only, or every page would bring 200 values along.
      [c => c.queryRecordNames(), '/records/query',
        { zoneID: ZONE, query: { recordType: 'KVBlob' }, resultsLimit: 200, desiredKeys: [] }],
    ]
    for (const [call, path, body] of sent) {
      requests.length = 0
      await call(client)
      expect(requests).toMatchObject([
        { method: 'POST', url: url(`/private${path}`), headers: { 'Content-Type': 'application/json' } },
      ])
      expect(requests[0].body).toEqual(body)
    }
  })

  it('is not sent without an API token or a signed-in user', async () => {
    await each({
      'no API token': { config: { apiToken: '' }, code: ErrorCode.CONTAINER_MISCONFIGURED },
      'nobody signed in': { config: { getAuthToken: () => null }, code: ErrorCode.NOT_SIGNED_IN },
    }, async ({ config, code }) => {
      const { client, requests } = serveCloudKit(undefined, config)
      expect((await failure(client.getRecord('a'))).code).toBe(code)
      expect(await client.isReachable()).toBe(false)
      expect(await client.getAccountId()).toBeNull()
      expect(requests).toEqual([])
    })
  })

  it('fails with what CloudKit says, or with what the status says where it says nothing', async () => {
    /** From something in between, which knows nothing of CloudKit. */
    const page = (statuses: number[], code: string) =>
      Object.fromEntries(statuses.map(status => [`HTTP ${status}`, [{ status, text: '<html>' }, { code }] as const]))
    await each<readonly [CloudKitReply, object]>({
      'a full account': [{ json: { serverErrorCode: 'QUOTA_EXCEEDED' } }, { code: ErrorCode.QUOTA_EXCEEDED }],
      'a busy server': [{ status: 503, json: BUSY }, { code: ErrorCode.RATE_LIMITED, retryAfterMs: 7000 }],
      'one that does not say for how long': [
        { json: { serverErrorCode: 'TRY_AGAIN_LATER' } }, { code: ErrorCode.RATE_LIMITED, retryAfterMs: undefined },
      ],
      'trouble on their side': [{ status: 500, json: { serverErrorCode: 'INTERNAL_ERROR' } },
        { code: ErrorCode.RATE_LIMITED }],
      // Rights in the CloudKit Console. Signing in again would change nothing.
      'no access': [{ json: { serverErrorCode: 'ACCESS_DENIED' } }, { code: ErrorCode.CONTAINER_MISCONFIGURED }],
      'something new': [{ json: { serverErrorCode: 'NEW', reason: 'who knows' } },
        { code: ErrorCode.UNKNOWN, serverErrorCode: 'NEW' }],
      // Neither that the record is not there, nor that it is saved.
      'an answer cut short': [{ text: '{"records":[{"recordNa' }, { code: ErrorCode.UNKNOWN }],
      'an odd one': [{ json: 7 }, { code: ErrorCode.UNKNOWN }],
      ...page([429, 500, 502, 504], ErrorCode.RATE_LIMITED),
      ...page([400, 404, 501, 505], ErrorCode.UNKNOWN),
    }, async ([reply, expected]) => {
      const onAuthExpired = jest.fn()
      const { client } = serveCloudKit(() => reply, { onAuthExpired })
      expect(await failure(client.getRecord('a'))).toMatchObject(expected)
      expect(await failure(client.saveRecord('a', '1'))).toMatchObject(expected)
      expect(onAuthExpired).not.toHaveBeenCalled()
    })

    const offline = serveCloudKit(() => {
      throw new TypeError('Network request failed')
    })
    expect(await failure(offline.client.getRecord('a'))).toMatchObject({
      code: ErrorCode.NETWORK_UNAVAILABLE, cause: { message: 'Network request failed' },
    })
  })

  it('is given up and aborted when it takes too long, also when only the end of the answer is missing', async () => {
    const stalled = (): Promise<never> => new Promise(() => {})
    for (const [answer, timeoutMs] of [[stalled, undefined], [() => ({ text: stalled }), 5_000]] as const) {
      const { client, requests } = serveCloudKit(answer, { timeoutMs })
      const work = failure(client.getRecord('a'))
      await wait((timeoutMs ?? 30_000) - 1)
      expect(requests[0].signal?.aborted).toBe(false)
      await wait(1)
      expect((await work).code).toBe(ErrorCode.TIMEOUT)
      expect(requests[0].signal?.aborted).toBe(true)
    }
    // Neither is a limit.
    for (const timeoutMs of [0, Infinity]) {
      const { client, requests } = serveCloudKit(stalled, { timeoutMs })
      void client.getRecord('a')
      await wait(3_600_000)
      expect(requests[0].signal?.aborted).toBe(false)
    }
  })

  it('fails with what is told for its record, and is not sent again', async () => {
    await each<Call>({
      getRecord: c => c.getRecord('a'),
      getRecords: c => c.getRecords(['a']),
      saveRecord: c => c.saveRecord('a', '1'),
      saveRecords: c => c.saveRecords([['a', '1']]),
      saveRecordIfUnchanged: c => c.saveRecordIfUnchanged('a', '1', 'tag'),
      deleteRecord: c => c.deleteRecord('a'),
      deleteRecords: c => c.deleteRecords(['a']),
    }, async (call, name) => {
      // An error may come without the name of its record.
      for (const result of [BUSY, { ...BUSY, recordName: undefined }]) {
        const { client, paths } = serveCloudKit(({ names }) => results(names, result))
        const error = await failure(call(client))
        expect(error).toMatchObject({ code: ErrorCode.RATE_LIMITED, serverErrorCode: 'THROTTLED', retryAfterMs: 7000 })
        expect(error.failures?.map(({ key }) => key)).toEqual(name.endsWith('Records') ? ['a'] : undefined)
        expect(paths()).toHaveLength(1)
      }
      // Nor is it taken for done when nothing is told.
      for (const json of [{}, { records: [] }]) {
        const { client, paths } = serveCloudKit(() => ({ json }))
        expect((await failure(call(client))).code).toBe(ErrorCode.UNKNOWN)
        expect(paths()).toHaveLength(1)
      }
    })
  })
})

describe('records', () => {
  it('that are not there are absent to a read and as good as deleted', async () => {
    const { client, paths } = serveCloudKit(({ names }) => results(names, { serverErrorCode: 'NOT_FOUND' }))
    expect(await client.getRecord('a')).toBeNull()
    expect(await client.getRecordWithMeta('a')).toBeNull()
    expect(await client.getRecords(['a', 'b'])).toEqual([null, null])
    await client.deleteRecord('a')
    await client.deleteRecords(['a', 'b'])
    // Which says nothing about the zone.
    expect(paths().filter(path => path.startsWith('/zones'))).toEqual([])

    // To a save that needs one it may, but the zone is there, and the save is not sent twice.
    const saving = client.saveRecordIfUnchanged('a', '1', 'tag')
    expect(await failure(saving)).toMatchObject({ serverErrorCode: 'NOT_FOUND' })
    expect(paths().slice(5)).toEqual(['/records/modify', '/zones/lookup'])
  })

  it('come with their time and tag, and a conditional save that is refused with the value they have now', async () => {
    const stored = { ...record('a', 'theirs'), modified: { timestamp: 1_700_000_000_000 }, recordChangeTag: 'tag-9' }
    const { client } = serveCloudKit(({ path }) => ({
      json: {
        records: [path === '/records/lookup'
          ? stored
          : { recordName: 'a', serverErrorCode: 'CONFLICT', serverRecord: stored }],
      },
    }))
    const read = { value: 'theirs', modifiedAt: 1_700_000_000_000, recordChangeTag: 'tag-9' }
    expect(await client.getRecordWithMeta('a')).toEqual(read)
    expect(await client.getRecordsWithMeta(['a'])).toEqual([read])

    const saves: Call[] = [c => c.saveRecordIfUnchanged('a', 'mine', 'tag-8'), c => c.saveRecord('a', 'mine')]
    for (const save of saves)
      expect(await failure(save(client))).toMatchObject({ code: ErrorCode.CONFLICT, serverValue: 'theirs' })
    Object.assign(stored, { fields: {} })
    for (const save of saves)
      expect(await failure(save(client))).toMatchObject({ code: ErrorCode.CONFLICT, serverValue: null })
  })

  it('are refused before anything is sent when they are too large or not a string', async () => {
    const { client, requests } = serveCloudKit()
    // Two bytes each, so this is just what fits.
    const largest = '\u00e9'.repeat(MIB / 2)
    await each<(value: string) => Promise<void>>({
      saveRecord: value => client.saveRecord('a', value),
      saveRecords: value => client.saveRecords([['fits', 'v'], ['a', value]]),
      saveRecordIfUnchanged: value => client.saveRecordIfUnchanged('a', value, 'tag'),
    }, async (save) => {
      requests.length = 0
      expect(await failure(save(`${largest}x`))).toMatchObject({
        code: ErrorCode.PAYLOAD_TOO_LARGE, limitBytes: MIB, actualBytes: MIB + 1,
      })
      expect((await failure(save(undefined as unknown as string))).code).toBe(ErrorCode.INVALID_KEY)
      expect(requests).toEqual([])
      await save(largest)
      expect(requests).toHaveLength(1)
    })
  })

  it('go in as few requests as their number and size allow', async () => {
    const { client, requests } = serveCloudKit(({ path, names }) => path === '/records/lookup'
      // In an order of its own, which CloudKit does not rule out.
      ? { json: { records: names.map(name => record(name, `value of ${name}`)).reverse() } }
      : undefined)
    const sizes = async (call: Call): Promise<number[]> => {
      requests.length = 0
      await call(client)
      return requests.map(({ names }) => names.length)
    }
    expect(await client.getRecords(MANY)).toEqual(MANY.map(name => `value of ${name}`))
    expect(requests.map(({ names }) => names.length)).toEqual([200, 200, 50])
    expect(await sizes(c => c.saveRecords(MANY.map(name => [name, 'v'])))).toEqual([200, 200, 50])
    expect(await sizes(c => c.deleteRecords(MANY))).toEqual([200, 200, 50])
    // At most 2 MiB of values, which two of the largest just are.
    const largest = 'x'.repeat(MIB)
    expect(await sizes(c => c.saveRecords([['a', largest], ['b', largest], ['c', 'x']]))).toEqual([2, 1])
    for (const nothing of [c => c.getRecords([]), c => c.saveRecords([]), c => c.deleteRecords([])] as Call[])
      expect(await sizes(nothing)).toEqual([])
  })

  it('that cannot be read are named, each with the reason', async () => {
    const odd: Record<string, object> = {
      k1: { recordType: 'Other' },
      k2: { serverErrorCode: 'NOT_FOUND' },
      k3: { recordName: undefined, serverErrorCode: 'INTERNAL_ERROR' },
      k4: { fields: { value: { value: 7 } } },
    }
    const { client, requests } = serveCloudKit(({ names }) => ({
      // Nothing at all about the last one.
      json: { records: names.filter(name => name !== 'k201').map(name => ({ ...record(name, name), ...odd[name] })) },
    }))
    expect(await failed(client.getRecords(MANY.slice(0, 202)))).toEqual([
      ['k1', ErrorCode.INVALID_KEY], ['k3', ErrorCode.RATE_LIMITED], ['k201', ErrorCode.UNKNOWN],
    ])
    expect(requests).toHaveLength(2)
    expect((await failure(client.getRecord('k1'))).code).toBe(ErrorCode.INVALID_KEY)
    expect((await failure(client.getRecord('k201'))).code).toBe(ErrorCode.UNKNOWN)
    // One with something else in it has no value of ours.
    expect(await client.getRecords(['k0', 'k2', 'k4'])).toEqual(['k0', null, null])
    expect(await client.getRecordWithMeta('k4')).toBeNull()

    const silent = serveCloudKit(() => ({ json: {} }))
    expect(await failed(silent.client.getRecords(['a', 'b'])))
      .toEqual([['a', ErrorCode.UNKNOWN], ['b', ErrorCode.UNKNOWN]])
  })

  it('that were not written are named, and no others', async () => {
    const odd: Record<string, object> = {
      b: { serverErrorCode: 'NOT_FOUND' }, c: { recordName: undefined, serverErrorCode: 'THROTTLED' },
    }
    const { client, paths } = serveCloudKit(({ names }) => ({
      // Nothing at all about the last one.
      json: { records: names.filter(name => name !== 'd').map(recordName => ({ recordName, ...odd[recordName] })) },
    }))
    const [c, d] = [['c', ErrorCode.RATE_LIMITED], ['d', ErrorCode.UNKNOWN]]
    expect(await failed(client.saveRecords([['a', '1'], ['b', '2'], ['c', '3'], ['d', '4']])))
      .toEqual([['b', ErrorCode.UNKNOWN], c, d])
    expect(await failed(client.deleteRecords(['a', 'b', 'c', 'd']))).toEqual([c, d])
    // Some have been written, so the zone is there.
    expect(paths()).toEqual(['/records/modify', '/records/modify'])

    // Of several requests, the one that fails is the last to be sent.
    for (const [failing, keys] of [[0, undefined], [1, MANY.slice(200)]] as const) {
      const many = serveCloudKit((_, nth) => (nth === failing ? { status: 503, json: BUSY } : undefined))
      const error = await failure(many.client.saveRecords(MANY.map(name => [name, 'v'])))
      expect(error).toMatchObject({ code: ErrorCode.RATE_LIMITED, retryAfterMs: 7000 })
      expect(error.failures?.map(({ key }) => key)).toEqual(keys)
      expect(many.requests).toHaveLength(failing + 1)
    }
  })
})

describe('the zone of the key-value records', () => {
  /** How CloudKit may tell that there is none. */
  const TOLD: Record<string, (names: string[]) => CloudKitReply> = {
    'for each record': names => (names.length > 0 ? results(names, NO_ZONE) : { status: 404, json: NO_ZONE }),
    'for the request': () => ({ status: 404, json: NO_ZONE }),
  }
  const zone = (fields: object): CloudKitReply => ({ json: { zones: [{ zoneID: ZONE, ...fields }] } })

  /** A user without the zone, until a request for it is answered with `making`. */
  function withoutZone(tell: (names: string[]) => CloudKitReply, making?: CloudKitReply) {
    let isMade = false
    return serveCloudKit(({ path, names }) => {
      const isMaking = path === '/zones/modify'
      isMade ||= isMaking
      if (isMaking) return making
      return isMade ? undefined : tell(names)
    })
  }

  it('is not there before the first save, which reads as an empty store', async () => {
    await each(TOLD, async (tell, told) => {
      const { client, requests, paths } = withoutZone(tell)
      expect(await client.getRecord('a')).toBeNull()
      expect(await client.getRecords(['a', 'b'])).toEqual([null, null])
      expect(await client.queryRecordNames()).toEqual([])
      await client.deleteRecord('a')
      await client.deleteRecords(['a', 'b'])
      // Not made by looking.
      expect(paths().filter(path => path.startsWith('/zones'))).toEqual([])

      requests.length = 0
      expect(await client.getRecords(MANY)).toEqual(MANY.map(() => null))
      await client.deleteRecords(MANY)
      // Told for the first request of a batch, it holds for the others.
      expect(requests).toHaveLength(told === 'for the request' ? 2 : 6)
    })
  })

  it('is made by the first save, which is then sent again', async () => {
    const saves: Call[] = [c => c.saveRecord('a', '1'), c => c.saveRecords([['a', '1'], ['b', '2']])]
    await each(TOLD, async (tell) => {
      for (const save of saves) {
        const { client, requests, paths } = withoutZone(tell)
        await save(client)
        expect(paths()).toEqual(['/records/modify', '/zones/modify', '/records/modify'])
        expect(requests[1].body).toEqual({ operations: [{ operationType: 'create', zone: { zoneID: ZONE } }] })
        expect(requests[2].body).toEqual(requests[0].body)
        await save(client)
        expect(paths().slice(3)).toEqual(['/records/modify'])
      }
    })
  })

  it('may be made by another device meanwhile, and what keeps it from being made fails the save', async () => {
    await each<[CloudKitReply, object | null]>({
      'made meanwhile, told for the zone': [zone({ serverErrorCode: 'EXISTS' }), null],
      'made meanwhile, told for the request': [{ status: 409, json: { serverErrorCode: 'EXISTS' } }, null],
      'a full account': [zone({ serverErrorCode: 'QUOTA_EXCEEDED' }), { code: ErrorCode.QUOTA_EXCEEDED }],
      'a busy zone': [zone(BUSY), { code: ErrorCode.RATE_LIMITED, retryAfterMs: 7000 }],
      'a busy server': [{ status: 503, json: BUSY }, { code: ErrorCode.RATE_LIMITED, retryAfterMs: 7000 }],
    }, async ([making, expected]) => {
      const { client, paths } = withoutZone(TOLD['for each record'], making)
      const saving = client.saveRecord('a', '1')
      if (expected == null) await saving
      else expect(await failure(saving)).toMatchObject(expected)
      expect(paths()).toEqual(['/records/modify', '/zones/modify', ...(expected == null ? ['/records/modify'] : [])])
    })

    // Made, and still not there: that is not tried for ever.
    const { client, paths } = serveCloudKit(({ path, names }) =>
      (path === '/zones/modify' ? undefined : results(names, NO_ZONE)))
    expect(await failure(client.saveRecord('a', '1'))).toMatchObject({
      code: ErrorCode.CONTAINER_MISCONFIGURED, serverErrorCode: 'ZONE_NOT_FOUND',
    })
    expect(paths()).toEqual(['/records/modify', '/zones/modify', '/records/modify'])
  })

  it('is asked about once per sign-in, when a failure may mean that it is missing', async () => {
    await each<[fail: (names: string[]) => CloudKitReply, message: string]>({
      'for each record': [names => results(names, ODD), 'BAD_REQUEST - unexpected'],
      'for the request': [() => ({ status: 400, json: ODD }), 'BAD_REQUEST - unexpected'],
      'by the status alone': [() => ({ status: 404, text: '' }), 'HTTP 404'],
    }, async ([fail, message]) => {
      const state = { token: 'reads', isMade: false, lookup: zone(NO_ZONE) as CloudKitReply | undefined }
      const { client, requests, paths } = serveCloudKit(({ path, names }) => {
        if (path === '/zones/lookup') return state.lookup
        state.isMade ||= path === '/zones/modify'
        return state.isMade ? undefined : fail(names)
      }, { getAuthToken: () => state.token })

      expect(await client.getRecords(['a', 'b'])).toEqual([null, null])
      expect(paths()).toEqual(['/records/lookup', '/zones/lookup'])
      expect(requests[1].body).toEqual({ zones: [ZONE] })

      state.token = 'saves'
      await client.saveRecords([['a', '1'], ['b', '2']])
      expect(paths().slice(2)).toEqual(['/records/modify', '/zones/lookup', '/zones/modify', '/records/modify'])

      // It is there, or nobody can say: the failure is what it was, and nothing is sent twice.
      const lookups = { there: undefined, unsaid: { status: 400, json: { ...ODD, reason: 'another' } } }
      for (const [token, lookup] of Object.entries(lookups)) {
        Object.assign(state, { token, lookup, isMade: false })
        requests.length = 0
        for (const call of [c => c.saveRecord('a', '1'), c => c.getRecord('a')] as Call[])
          expect((await failure(call(client))).message).toContain(message)
        expect(paths()).toEqual(['/records/modify', '/zones/lookup', '/records/lookup'])
      }
    })
  })
})

describe('listing the keys', () => {
  const UNINDEXED = { serverErrorCode: 'BAD_REQUEST', reason: 'Field \'recordName\' is not marked queryable' }
  const named = (...names: string[]): object[] => names.map(recordName => ({ recordName, recordType: 'KVBlob' }))
  const removed = (recordName: string): object => ({ recordName, deleted: true })
  /** An answer of the zone's change feed, and an ordinary one. */
  const feed = (fields: object): CloudKitReply => ({ json: { zones: [{ zoneID: ZONE, ...fields }] } })
  const page = (records: object[], syncToken = 't1', moreComing = false): CloudKitReply =>
    feed({ records, syncToken, moreComing })
  const circling = (): never => {
    throw new Error('It goes round in circles.')
  }

  /** A server that refuses the query for want of an index. Each walk through the change feed gets `answers`. */
  function withoutIndex(answers: CloudKitReply[]) {
    let asked = 0
    return serveCloudKit(({ path }) => {
      if (path === '/records/query') return { status: 400, json: UNINDEXED }
      if (path !== '/changes/zone') return undefined
      asked += 1
      return asked > 20 ? circling() : answers[(asked - 1) % answers.length]
    })
  }

  it('goes through the query page by page', async () => {
    const pages = [
      { records: [...named('a', 'b'), {}], continuationMarker: 'm1' },
      { continuationMarker: 'm2' },
      { records: named('c') },
    ]
    const { client, requests } = serveCloudKit((_, nth) => ({ json: pages[nth] }))
    expect(await client.queryRecordNames()).toEqual(['a', 'b', 'c'])
    expect(requests.map(({ path, body }) => [path, body.continuationMarker]))
      .toEqual([['/records/query', undefined], ['/records/query', 'm1'], ['/records/query', 'm2']])

    // Stopping there would leave names out, here as in the change feed below.
    const first = { json: { records: named('a'), continuationMarker: 'm1' } }
    await each<CloudKitReply>({ 'the same page again': first, 'no JSON': { text: '<html>' } }, async (second) => {
      const cut = serveCloudKit((_, nth) => (nth > 5 ? circling() : nth === 0 ? first : second))
      expect((await failure(cut.client.queryRecordNames())).code).toBe(ErrorCode.UNKNOWN)
    })
  })

  it('goes through the change feed of the zone where CloudKit refuses the query', async () => {
    const other = (recordName: string): object => ({ recordName, recordType: 'Other' })
    const { client, requests, paths } = withoutIndex([
      page([...named('a', 'b', 'c'), removed('b'), other('x'), { recordName: 'untyped' }, {}], 't1', true),
      // A page on which nothing changed.
      feed({ syncToken: 't2', moreComing: true }),
      page([removed('a'), other('c'), ...named('d', 'a')], 't3'),
    ])
    // One that does not say its type is listed: leaving it out could hide a key.
    expect(await client.queryRecordNames()).toEqual(['untyped', 'd', 'a'])
    const asked = { zoneID: ZONE, desiredKeys: [], desiredRecordTypes: ['KVBlob'] }
    expect(requests.slice(2).map(({ body }) => body)).toEqual([
      { zones: [asked] }, { zones: [{ ...asked, syncToken: 't1' }] }, { zones: [{ ...asked, syncToken: 't2' }] },
    ])
    const walk = ['/changes/zone', '/changes/zone', '/changes/zone']
    expect(paths()).toEqual(['/records/query', '/zones/lookup', ...walk])

    // The query is not tried again for this type, and for another one it is.
    requests.length = 0
    expect(await client.queryRecordNames()).toEqual(['untyped', 'd', 'a'])
    expect(await client.queryRecordNames('Other')).toEqual(['x', 'untyped', 'c'])
    expect(paths()).toEqual([...walk, '/records/query', ...walk])
  })

  it('gives nothing where nobody has saved anything', async () => {
    await each({
      'no zone, told for the zone': feed(NO_ZONE),
      'no zone, told for the request': { status: 404, json: NO_ZONE },
      'a zone the user has deleted': feed({ serverErrorCode: 'USER_DELETED_ZONE' }),
      'a zone without records': page([]),
    }, async (answer) => {
      expect(await withoutIndex([answer]).client.queryRecordNames()).toEqual([])
    })
    // Record types come into being with their first record, so there is no need to look any further.
    const { client, paths } = serveCloudKit(({ path }) => path === '/records/query'
      ? { status: 400, json: { serverErrorCode: 'BAD_REQUEST', reason: 'Did not find record type: KVBlob' } }
      : undefined)
    expect(await client.queryRecordNames()).toEqual([])
    expect(paths()).not.toContain('/changes/zone')
  })

  it('names the missing index when the feed answers in an unknown way, and tries the query again later', async () => {
    await each({
      'a refusal': { status: 400, json: ODD },
      'no such address': { status: 404, json: {} },
      'no zone in it': { json: {} },
      'records that are no list': feed({ records: {}, syncToken: 't1', moreComing: false }),
      'no sync token': feed({ records: [], moreComing: false }),
      'an empty sync token': feed({ records: [], syncToken: '', moreComing: false }),
      'not whether more is coming': feed({ records: [], syncToken: 't1' }),
      'a failure of its own': feed({ serverErrorCode: 'NOT_SUPPORTED_BY_ZONE' }),
      // Stopping there would leave names out, and a migration would copy a part and report success.
      'the same page again and again': page(named('a'), 'stuck', true),
    }, async (answer) => {
      const { client, paths } = withoutIndex([answer])
      for (let times = 1; times <= 2; times += 1) {
        const error = await failure(client.queryRecordNames())
        expect(error).toMatchObject({ code: ErrorCode.CONTAINER_MISCONFIGURED, serverErrorCode: 'BAD_REQUEST' })
        expect(error.message).toContain('not marked queryable')
        expect(paths().filter(path => path === '/records/query')).toHaveLength(times)
      }
    })
  })

  it('fails with what has nothing to do with the index as what it is', async () => {
    const busy = { status: 503, json: BUSY }
    await each<[CloudKitReply[], string]>({
      'an ended session': [
        [{ status: 421, json: { serverErrorCode: 'AUTHENTICATION_REQUIRED' } }], ErrorCode.AUTH_EXPIRED,
      ],
      'a busy server': [[busy], ErrorCode.RATE_LIMITED],
      'a busy zone': [[feed({ serverErrorCode: 'ZONE_BUSY' })], ErrorCode.RATE_LIMITED],
      // Not the names so far.
      'one on a later page': [[page(named('a'), 't1', true), busy], ErrorCode.RATE_LIMITED],
    }, async ([answers, code]) => {
      expect((await failure(withoutIndex(answers).client.queryRecordNames())).code).toBe(code)
    })
    const { client, paths } = serveCloudKit(() => busy)
    expect((await failure(client.queryRecordNames())).code).toBe(ErrorCode.RATE_LIMITED)
    expect(paths()).toEqual(['/records/query'])
  })

  it('starts over in the feed when a later page of the query is refused', async () => {
    const { client, paths } = serveCloudKit(({ path, body }) => {
      if (path === '/changes/zone') return page(named('a', 'b', 'c'))
      if (path !== '/records/query') return undefined
      return body.continuationMarker == null
        ? { json: { records: named('a', 'b'), continuationMarker: 'm1' } }
        : { status: 400, json: ODD }
    })
    expect(await client.queryRecordNames()).toEqual(['a', 'b', 'c'])
    expect(await client.queryRecordNames()).toEqual(['a', 'b', 'c'])
    // Only a refused first page says that there is no index.
    expect(paths().filter(path => path === '/records/query')).toHaveLength(4)
  })
})
