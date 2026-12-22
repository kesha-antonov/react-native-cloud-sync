import { ErrorCode, type CloudSyncError } from '../errors'
import { cloudKit } from '../providers/cloudKit'
import { cloudKitEncrypted } from '../providers/cloudKitEncrypted'
import { icloudKV } from '../providers/icloudKV'
import { createCloudStore } from '../store'
import type { CloudProvider } from '../types'

const native = (globalThis as unknown as {
  __RNCloudSync: { module: Record<string, jest.Mock>; reset: () => void }
}).__RNCloudSync

beforeEach(() => {
  native.reset()
  native.module.ckGetRecords.mockImplementation(
    (_type: string, names: string[]) => Promise.resolve(names.map(key => ({ key })))
  )
  for (const name of ['ckSaveRecords', 'ckDeleteRecords', 'kvSetItems'])
    native.module[name].mockResolvedValue([])
  native.module.isAvailable.mockResolvedValue(true)
  native.module.ckGetUserId.mockResolvedValue('_user')
})

const failed = { code: 'ERR_QUOTA_EXCEEDED', message: 'full' }

describe.each<[string, CloudProvider, string, string, boolean]>([
  ['cloudKit', cloudKit, 'KVBlob', '', false],
  ['cloudKitEncrypted', cloudKitEncrypted, 'EncryptedKVBlob', 'rncs-enc.', true],
])('%s batches', (_, provider, type, prefix, encrypted) => {
  it('reads in one native call, in the order asked for, duplicates included', async () => {
    native.module.ckGetRecords.mockResolvedValueOnce([
      { key: `${prefix}b`, value: 'B', modifiedAt: 2 },
      { key: `${prefix}a`, value: 'A', modifiedAt: 1 },
      { key: `${prefix}gone` },
    ])
    expect(await provider.multiGetWithMeta!(['a', 'gone', 'b', 'a'])).toEqual([
      { value: 'A', modifiedAt: 1 }, null, { value: 'B', modifiedAt: 2 }, { value: 'A', modifiedAt: 1 },
    ])
    expect(native.module.ckGetRecords.mock.calls).toEqual([
      [type, ['a', 'gone', 'b', 'a'].map(k => prefix + k), null, encrypted],
    ])
    expect(native.module.ckGetRecord).not.toHaveBeenCalled()
  })

  it('reports the server modification time of one key', async () => {
    native.module.ckGetRecords.mockResolvedValueOnce([{ key: `${prefix}a`, value: 'A', modifiedAt: 7 }])
    expect(await provider.getItemWithMeta!('a')).toEqual({ value: 'A', modifiedAt: 7 })
  })

  it('a record that could not be read is an error, never an absent key', async () => {
    native.module.ckGetRecords.mockResolvedValueOnce([
      { key: `${prefix}a`, value: 'A' },
      { key: `${prefix}b`, code: 'ERR_NETWORK_UNAVAILABLE', message: 'offline' },
    ])
    await expect(provider.multiGet!(['a', 'b'])).rejects.toMatchObject({
      code: ErrorCode.NETWORK_UNAVAILABLE, failures: [{ key: 'b' }],
    })
  })

  it('writes and deletes in one call each and names the app\'s keys that failed', async () => {
    native.module.ckSaveRecords.mockResolvedValueOnce([{ key: `${prefix}b`, ...failed }])
    const error = await provider.multiSet!([['a', '1'], ['b', '2']]).catch((e: unknown) => e as CloudSyncError)
    expect(error).toMatchObject({ code: ErrorCode.QUOTA_EXCEEDED, failures: [{ key: 'b' }] })
    expect(native.module.ckSaveRecords.mock.calls).toEqual([
      [type, [`${prefix}a`, `${prefix}b`], ['1', '2'], null, encrypted],
    ])

    await provider.multiRemove!(['a', 'b'])
    expect(native.module.ckDeleteRecords.mock.calls).toEqual([[[`${prefix}a`, `${prefix}b`], null]])
  })

  it('makes no call for an empty batch', async () => {
    expect(await provider.multiGet!([])).toEqual([])
    await provider.multiSet!([])
    await provider.multiRemove!([])
    for (const name of ['ckGetRecords', 'ckSaveRecords', 'ckDeleteRecords'])
      expect(native.module[name]).not.toHaveBeenCalled()
  })
})

describe('icloudKV batches', () => {
  it('reads, writes and removes with one bridge call each', async () => {
    native.module.kvGetItems.mockResolvedValueOnce({ a: '1' })
    expect(await icloudKV.multiGet!(['a', 'constructor'])).toEqual(['1', null])

    native.module.kvSetItems.mockResolvedValueOnce([{ key: 'b', ...failed }])
    await expect(icloudKV.multiSet!([['a', '1'], ['b', '2']])).rejects.toMatchObject({ failures: [{ key: 'b' }] })
    expect(native.module.kvSetItems.mock.calls).toEqual([[['a', 'b'], ['1', '2']]])

    await icloudKV.multiRemove!(['a', 'b'])
    expect(native.module.kvRemoveItems.mock.calls).toEqual([[['a', 'b']]])
  })
})

it('a store batch over native CloudKit is one call, not one per key', async () => {
  const store = createCloudStore({ providers: ['cloudKit'] })
  await store.multiSet(Array.from({ length: 50 }, (_, i) => [`k${i}`, 'v'] as [string, string]))
  await store.multiGet(Array.from({ length: 50 }, (_, i) => `k${i}`))
  expect(native.module.ckSaveRecords).toHaveBeenCalledTimes(1)
  expect(native.module.ckGetRecords).toHaveBeenCalledTimes(1)
  store.dispose()
})
