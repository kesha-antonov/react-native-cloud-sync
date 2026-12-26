import { type CloudSyncError, ErrorCode } from '../errors'
import type { CloudKitRestClient } from '../internal/cloudKitRest'
import { GoogleDriveClient } from '../internal/googleDriveRest'
import { checkKey } from '../internal/keys'
import { MAX_RETRY_AFTER_MS } from '../internal/records'
import { bytesOf, type CloudKitReply, each, failureOf, fakeDrives, onOwnClock, serveCloudKit } from './fakes'

/** What the clients of Google Drive and of CloudKit over REST tell whom, and what they believe of an answer. */

onOwnClock()

const source = { size: 1, read: () => Promise.resolve(bytesOf('v')) }
const sink = { write: () => Promise.resolve() }

afterEach(() => jest.restoreAllMocks())

it('no token ends up in the error about a request that did not get through', async () => {
  /** What some implementations of `fetch` reject with: the whole request. */
  const fetchImpl = ((url: string, { headers }: RequestInit) => {
    const tokens = `${decodeURIComponent(url)} ${new Headers(headers).get('Authorization')}`
    const e = new Error(`connect failed: ${url} ${tokens}`)
    return Promise.reject(Object.assign(e, { name: 'FetchError', config: { url, headers } }))
  }) as unknown as typeof fetch
  const kit = { apiToken: 'api/secret+1', getAuthToken: () => 'web/secret+2', fetchImpl }
  await each({
    Drive: () => new GoogleDriveClient({ getAccessToken: () => 'ya29.secret/token+1', fetchImpl }).getAllKeys(),
    CloudKit: () => serveCloudKit(undefined, kit).client.getRecord('k'),
  }, async (call: () => Promise<unknown>) => {
    const { code, cause } = await failureOf(call())
    expect(code).toBe(ErrorCode.NETWORK_UNAVAILABLE)
    expect(cause).toMatchObject({ name: 'FetchError', message: expect.stringContaining('connect failed') as string })
    expect((cause as Error).message).not.toContain('secret')
    expect(cause).not.toHaveProperty('config')
  })
})

it('the global fetch is not called as a method of a client, which browsers refuse', async () => {
  const drives = fakeDrives({ t: 'alice' })
  drives.seed('alice', 'k', 'v')
  // It says nothing of times, which is no reason to fail.
  const record = { recordName: 'k', fields: { value: { value: 'v' } } }
  await each({
    Drive: [drives.fetchImpl, () => new GoogleDriveClient({ getAccessToken: () => 't' }).getItem('k')],
    CloudKit: [
      serveCloudKit(() => ({ json: { records: [record] } })).config.fetchImpl!,
      () => serveCloudKit(undefined, { fetchImpl: undefined }).client.getRecord('k'),
    ],
  }, async ([answer, read]: [typeof fetch, () => Promise<unknown>]) => {
    jest.spyOn(globalThis, 'fetch').mockImplementation(function (this: unknown, ...request) {
      if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation')
      return answer(...request)
    })
    expect(await read()).toBe('v')
  })
})

it('an id that Drive gives out stays in its place in the address', async () => {
  const drives = fakeDrives({ t: 'alice' })
  const { id } = drives.put('alice', '../about?x=', 'k', 'v')
  const client = new GoogleDriveClient({ getAccessToken: () => 't', fetchImpl: drives.fetchImpl })
  expect(await client.getItem('k')).toBe('v')
  await client.setItem('k', 'w')
  await client.downloadFile('k', sink)
  await client.uploadFile('k', source)
  await client.removeItem('k')
  const named = drives.calls.filter(call => call.id === id)
  expect(named.map(({ call }) => call.split(' ')[0])).toEqual(['GET', 'PATCH', 'GET', 'GET', 'PATCH', 'DELETE'])
})

it('CloudKit is believed no address without TLS, no value of another record and no wait of years', async () => {
  const open = jest.fn()
  await each<[CloudKitReply['json'], (client: CloudKitRestClient) => Promise<unknown>, Partial<CloudSyncError>]>({
    'an address to download from': [
      { records: [{ recordName: 'r', fields: { f: { value: { downloadURL: 'http://cvws.example/${f}' } } } }] },
      c => c.fetchAsset('r', 'f'), { serverErrorCode: 'UNTRUSTED_URL' },
    ],
    'an address to upload to': [
      { tokens: [{ url: 'http://upload.example/a' }] },
      c => c.uploadAsset('r', 'f', bytesOf('v')), { serverErrorCode: 'UNTRUSTED_URL' },
    ],
    'another record': [
      { records: [{ recordName: 'other', fields: { value: { value: 'not mine' } } }] },
      c => c.getRecord('k'), { code: ErrorCode.UNKNOWN },
    ],
    'a wait': [
      { serverErrorCode: 'THROTTLED', retryAfter: 1e9 }, c => c.getRecord('k'), { retryAfterMs: MAX_RETRY_AFTER_MS },
    ],
  }, async ([json, ask, e]) => {
    const xhrImpl = () => ({ open, send: () => undefined, upload: {} }) as unknown as XMLHttpRequest
    expect(await failureOf(ask(serveCloudKit(() => ({ json }), { xhrImpl }).client))).toMatchObject(e)
    expect(open).not.toHaveBeenCalled()
  })
})

it('a key with half of a surrogate pair is refused before anything is sent', async () => {
  // It stands in no URL. In a body it turns into another character, so the file
  // is not found again and every save makes a new one.
  const HALF = 'a\uD83D'
  const drives = fakeDrives({ t: 'alice' })
  const client = new GoogleDriveClient({ getAccessToken: () => 't', fetchImpl: drives.fetchImpl })
  for (const name of [HALF, '', undefined as unknown as string])
    for (const call of [
      () => client.getItem(name), () => client.getItems(['ok', name]),
      () => client.getItemWithMeta(name), () => client.getItemsWithMeta(['ok', name]),
      () => client.setItem(name, 'v'), () => client.setItems([['ok', 'v'], [name, 'v']]),
      () => client.removeItem(name), () => client.removeItems(['ok', name]),
      () => client.uploadFile(name, source), () => client.downloadFile(name, sink),
    ])
      expect((await failureOf(call())).code).toBe(ErrorCode.INVALID_KEY)
  expect(drives.calls).toEqual([])

  for (const provider of ['icloudKV', 'googleDrive', 'cloudKit'] as const)
    for (const key of [HALF, '\uDE00a', '\uDE00\uD83D', `${HALF}b`])
      expect(checkKey(key, [provider])?.reason).toBe('a key must not contain half of a surrogate pair')
  expect(checkKey('a\uD83D\uDE00\uD83D\uDE00', ['icloudKV', 'googleDrive'])).toBeNull()
})
