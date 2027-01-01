import { configureCloudKit } from '../config'
import { ErrorCode } from '../errors'
import { cloudKit, cloudKitDefaultZone } from '../providers/cloudKit'
import { createCloudStore } from '../store'
import { fakeCloudKits, native } from './fakes'

const on = native.module
const NAME = 'cloudKitDefaultZone'

type Zone = string | null

/** The device's CloudKit database, with the records of each zone. */
function fakeZones() {
  const zones = new Map<Zone, Map<string, string>>([[null, new Map()], ['RNCloudSync', new Map()]])
  const requests: [zone: Zone, names: string[]][] = []
  const at = (zone: Zone, names: string[]): Map<string, string> => {
    requests.push([zone, names])
    return zones.get(zone)!
  }
  on.isAvailable.mockResolvedValue(true)
  on.ckGetUserId.mockResolvedValue('_user')
  on.ckGetRecord.mockImplementation((_: string, name: string, zone: Zone) =>
    Promise.resolve(at(zone, [name]).get(name) ?? null))
  on.ckGetRecords.mockImplementation((_: string, names: string[], zone: Zone) => {
    const records = at(zone, names)
    return Promise.resolve(names.map(key => ({ key, value: records.get(key) })))
  })
  on.ckSaveRecord.mockImplementation((_: string, name: string, value: string, zone: Zone) => {
    at(zone, [name]).set(name, value)
    return Promise.resolve()
  })
  on.ckSaveRecords.mockImplementation((_: string, names: string[], values: string[], zone: Zone) => {
    const records = at(zone, names)
    names.forEach((name, i) => records.set(name, values[i]))
    return Promise.resolve([])
  })
  on.ckDeleteRecord.mockImplementation((name: string, zone: Zone) => Promise.resolve(at(zone, [name]).delete(name)))
  on.ckDeleteRecords.mockImplementation((names: string[], zone: Zone) => {
    const records = at(zone, names)
    for (const name of names) records.delete(name)
    return Promise.resolve([])
  })
  on.ckQueryRecordNames.mockImplementation(() => Promise.resolve([...at(null, []).keys()]))
  on.ckListRecordNames.mockImplementation((_: string, zone: Zone) => Promise.resolve([...at(zone, []).keys()]))
  return { zones, requests, valuesIn: (zone: Zone) => Object.fromEntries(zones.get(zone)!) }
}

beforeEach(() => {
  jest.clearAllMocks()
  native.reset()
})

describe('the records of 0.6.0 and earlier, natively', () => {
  it('are read, written and removed in the default zone', async () => {
    fakeZones()
    await cloudKitDefaultZone.setItem('k', 'v')
    expect(await cloudKitDefaultZone.getItem('k')).toBe('v')
    await cloudKitDefaultZone.removeItem('k')
    await cloudKitDefaultZone.multiGet!(['a', 'b'])
    await cloudKitDefaultZone.multiSet!([['a', '1'], ['b', '2']])
    await cloudKitDefaultZone.multiRemove!(['a', 'b'])

    expect(on.ckGetRecord.mock.calls).toEqual([['KVBlob', 'k', null, false]])
    expect(on.ckSaveRecord.mock.calls).toEqual([['KVBlob', 'k', 'v', null, false]])
    expect(on.ckDeleteRecord.mock.calls).toEqual([['k', null]])
    expect(on.ckGetRecords.mock.calls).toEqual([['KVBlob', ['a', 'b'], null, false]])
    expect(on.ckSaveRecords.mock.calls).toEqual([['KVBlob', ['a', 'b'], ['1', '2'], null, false]])
    expect(on.ckDeleteRecords.mock.calls).toEqual([[['a', 'b'], null]])
  })

  it('are listed by a query, since the default zone has no change feed', async () => {
    on.ckQueryRecordNames.mockResolvedValueOnce(['k', 'rncs-enc.secret'])
    expect(await cloudKitDefaultZone.getAllKeys()).toEqual(['k'])
    expect(on.ckQueryRecordNames.mock.calls).toEqual([['KVBlob']])
    expect(on.ckListRecordNames).not.toHaveBeenCalled()
  })

  it('do not share a request with those of cloudKit', async () => {
    const { requests, valuesIn } = fakeZones()
    const keys = ['a', 'b', 'c', 'd', 'e']
    await Promise.all(keys.flatMap(k => [cloudKit.setItem(k, 'new'), cloudKitDefaultZone.setItem(k, 'old')]))
    expect(valuesIn('RNCloudSync')).toEqual(Object.fromEntries(keys.map(k => [k, 'new'])))
    expect(valuesIn(null)).toEqual(Object.fromEntries(keys.map(k => [k, 'old'])))
    // Those of one zone do.
    expect(requests.length).toBeLessThan(keys.length * 2)
  })

  it('name the provider in an error, and refuse the keys of cloudKitEncrypted', async () => {
    on.ckGetRecord.mockRejectedValueOnce(Object.assign(new Error('offline'), { code: ErrorCode.NETWORK_UNAVAILABLE }))
    await expect(cloudKitDefaultZone.getItem('k'))
      .rejects.toMatchObject({ code: ErrorCode.NETWORK_UNAVAILABLE, provider: NAME })
    await expect(cloudKitDefaultZone.removeItem('rncs-enc.k')).rejects.toMatchObject({ code: ErrorCode.INVALID_KEY })
  })

  it('are brought over by migrate()', async () => {
    const { zones, valuesIn } = fakeZones()
    zones.set(null, new Map([['a', '1'], ['b', '2']]))
    const store = createCloudStore({ providers: ['cloudKit'] })
    const result = await store.migrate({ from: NAME, to: 'cloudKit' })
    store.dispose()

    expect(result).toMatchObject({ failed: [], skipped: [] })
    expect([...result.copied].sort()).toEqual(['a', 'b'])
    expect(valuesIn('RNCloudSync')).toEqual({ a: '1', b: '2' })
    expect(valuesIn(null)).toEqual({ a: '1', b: '2' })
  })

  it('leave newer values alone with the filter the docs give', async () => {
    const { zones, valuesIn } = fakeZones()
    zones.set(null, new Map([['a', 'old'], ['b', 'old']]))
    await cloudKit.setItem('b', 'new')
    const store = createCloudStore({ providers: ['cloudKit'] })
    const present = new Set(await cloudKit.getAllKeys())
    await store.migrate({ from: NAME, to: 'cloudKit', filter: key => !present.has(key) })
    store.dispose()
    expect(valuesIn('RNCloudSync')).toEqual({ a: 'old', b: 'new' })
  })
})

describe('the records of 0.6.0 and earlier, over REST', () => {
  it('are kept apart from those of cloudKit, and brought over by migrate()', async () => {
    native.setPlatform('android')
    const server = fakeCloudKits({ token: 'alice' })
    configureCloudKit({
      containerIdentifier: 'iCloud.test', apiToken: 'api', environment: 'development',
      getAuthToken: () => Promise.resolve('token'), fetchImpl: server.fetchImpl,
    })
    await cloudKitDefaultZone.multiSet!([['a', 'old'], ['b', 'old']])
    await cloudKit.setItem('b', 'new')
    expect(await cloudKit.getItem('a')).toBeNull()
    expect(await cloudKitDefaultZone.multiGet!(['a', 'b'])).toEqual(['old', 'old'])
    expect(await cloudKit.getItem('b')).toBe('new')
    expect((await cloudKitDefaultZone.getAllKeys()).sort()).toEqual(['a', 'b'])

    const store = createCloudStore({ providers: ['cloudKit'] })
    expect(await store.migrate({ from: NAME, to: 'cloudKit', filter: key => key === 'a' }))
      .toMatchObject({ copied: ['a'], failed: [] })
    store.dispose()
    expect(await cloudKit.multiGet!(['a', 'b'])).toEqual(['old', 'new'])

    await cloudKitDefaultZone.removeItem('a')
    expect(await cloudKitDefaultZone.getItem('a')).toBeNull()
    expect(await cloudKit.getItem('a')).toBe('old')
  })

  it('say so when CloudKit refuses to list them, and do not look in the other zone', async () => {
    native.setPlatform('android')
    const paths: string[] = []
    configureCloudKit({
      containerIdentifier: 'iCloud.test', apiToken: 'api', environment: 'development',
      getAuthToken: () => Promise.resolve('token'),
      fetchImpl: ((url: string) => {
        paths.push(new URL(url).pathname.split('/').slice(-2).join('/'))
        const text = JSON.stringify({ serverErrorCode: 'BAD_REQUEST', reason: 'Type is not marked indexable: KVBlob' })
        return Promise.resolve({ ok: false, status: 400, headers: new Headers(), text: () => Promise.resolve(text) })
      }) as unknown as typeof fetch,
    })
    await expect(cloudKitDefaultZone.getAllKeys()).rejects.toMatchObject({ serverErrorCode: 'BAD_REQUEST' })
    expect(paths).not.toContain('changes/zone')
  })
})
