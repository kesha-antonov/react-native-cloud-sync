import { type CloudSyncError, ErrorCode } from '../errors'
import { assets, cloudKit } from '../providers/cloudKit'
import { cloudKitEncrypted } from '../providers/cloudKitEncrypted'
import { icloudDocuments } from '../providers/icloudDocuments'
import { icloudKV } from '../providers/icloudKV'
import { icloudKV as icloudKVWeb } from '../providers/icloudKV.web'
import { createMemoryProvider } from '../providers/memory'
import { createCloudStore, type CloudStore } from '../store'
import type { AccountChangeEvent } from '../types'
import { disk, each, native } from './fakes'

type StoreOptions = Parameters<typeof createCloudStore>[0]

const on = native.module
const CLOUDKIT = {
  cloudKit: { provider: cloudKit, type: 'KVBlob', prefix: '', encrypted: false },
  cloudKitEncrypted: { provider: cloudKitEncrypted, type: 'EncryptedKVBlob', prefix: 'rncs-enc.', encrypted: true },
}
const offline = Object.assign(new Error('offline'), { code: ErrorCode.NETWORK_UNAVAILABLE })
const full = { code: ErrorCode.QUOTA_EXCEEDED, message: 'full' }

/** Without one method of the native module, as in a build older than it. */
async function without(method: string, run: () => Promise<void>): Promise<void> {
  const real = on[method]
  delete (on as Record<string, unknown>)[method]
  try {
    await run()
  }
  finally {
    on[method] = real
  }
}

beforeEach(() => {
  native.reset()
})

describe('who is signed in', () => {
  it('icloudKV asks the key-value store, never CloudKit', async () => {
    // The CloudKit calls construct a CKContainer, which raises in an app with
    // only the entitlement for the key-value store.
    for (const [status, account] of [['available', 'alice'], ['noAccount', null]] as const) {
      on.kvGetAccountStatus.mockResolvedValue(status)
      on.kvGetAccountId.mockResolvedValue(account)
      expect(await icloudKV.getAccountStatus()).toBe(status)
      expect(await icloudKV.isAvailable()).toBe(status === 'available')
      expect(await icloudKV.getAccountId!()).toBe(account)
    }
    for (const method of ['getAccountStatus', 'isAvailable', 'ckGetUserId']) expect(on[method]).not.toHaveBeenCalled()
  })

  it('CloudKit goes by the account of the device, and by its own user where there is none', async () => {
    await each(CLOUDKIT, async ({ provider }) => {
      on.kvGetAccountId.mockResolvedValue('device-alice')
      expect(await provider.getAccountId!()).toBe('device-alice')
      expect(on.ckGetUserId).not.toHaveBeenCalled()

      on.ckGetUserId.mockResolvedValue('_alice')
      on.kvGetAccountId.mockResolvedValue(null)
      expect(await provider.getAccountId!()).toBe('_alice')
      await without('kvGetAccountId', async () => expect(await provider.getAccountId!()).toBe('_alice'))
      on.ckGetUserId.mockResolvedValue(undefined)
      expect(await provider.getAccountId!()).toBeNull()

      on.getAccountStatus.mockResolvedValue('restricted')
      expect(await provider.getAccountStatus()).toBe('restricted')
    })
  })

  it('what waits in the queue is for that account only, also after a restart', async () => {
    const launch = (options: Partial<StoreOptions>): CloudStore => {
      const store = createCloudStore({ providers: ['cloudKit'], availabilityTtlMs: 0, ...options })
      store.registerProvider(createMemoryProvider({ name: 'other' }))
      return store
    }
    const signIn = (account: string | null): void => {
      on.kvGetAccountStatus.mockResolvedValue(account == null ? 'noAccount' : 'available')
      on.kvGetAccountId.mockResolvedValue(account)
    }
    await each({ 'the same user': 'alice', 'another one': 'bob' }, async (next) => {
      const onDropped = jest.fn()
      // A save without a connection, and a removal while nobody is signed in.
      on.isAvailable.mockResolvedValue(true)
      on.ckSaveRecord.mockRejectedValueOnce(offline).mockResolvedValue(undefined)
      signIn('alice')
      const saves = { outboxStorage: disk(), onDropped }
      const removals: Partial<StoreOptions>
        = { outboxStorage: disk(), onDropped, providers: ['icloudKV', 'other'], writeMode: 'mirror' }
      const [first, second] = [launch(saves), launch(removals)]
      await first.setItem('note', 'of alice')
      await second.setItem('k', 'v')
      signIn(null)
      await second.removeItem('k')
      for (const store of [first, second]) store.dispose()

      signIn(next)
      const again = [launch(saves), launch(removals)]
      expect(again.flatMap(store => store.pendingWrites())).toMatchObject([
        { provider: 'cloudKit', key: 'note', accountId: 'alice' },
        { provider: 'icloudKV', key: 'k', value: null, accountId: 'alice' },
      ])
      for (const store of again) {
        await store.flushOutbox()
        expect(store.pendingWrites()).toEqual([])
        store.dispose()
      }
      const isSame = next === 'alice'
      expect(on.ckSaveRecord).toHaveBeenCalledTimes(isSame ? 2 : 1)
      expect(on.kvRemoveItem).toHaveBeenCalledTimes(isSame ? 1 : 0)
      const dropped = onDropped.mock.calls.map(([e]: { reason: string }[]) => e.reason)
      expect(dropped).toEqual(isSame ? [] : ['accountChanged', 'accountChanged'])
    })
  })
})

describe('account events', () => {
  /** Every provider of the iCloud account, listening. */
  function listen() {
    const seen: Record<string, AccountChangeEvent[]> = { icloudKV: [], cloudKit: [], cloudKitEncrypted: [] }
    const stops = [icloudKV, cloudKit, cloudKitEncrypted].map(p => p.onAccountChange!(e => seen[p.name].push(e)))
    return { seen, stop: () => stops.forEach(stop => stop()) }
  }
  const event = (provider: string, status: string, identityChanged: boolean) => ({ status, identityChanged, provider })

  it('of one source are for its own providers, unless another user signed in', () => {
    const { seen, stop } = listen()
    const news = (payload: object): Record<string, AccountChangeEvent[]> => {
      for (const events of Object.values(seen)) events.length = 0
      native.emit('accountChange', payload)
      return seen
    }
    const both = (status: string, identityChanged: boolean) => ({
      cloudKit: [event('cloudKit', status, identityChanged)],
      cloudKitEncrypted: [event('cloudKitEncrypted', status, identityChanged)],
    })
    const own = event('icloudKV', 'noAccount', false)
    expect(news(own)).toEqual({ icloudKV: [own], cloudKit: [], cloudKitEncrypted: [] })
    expect(news(event('cloudKit', 'temporarilyUnavailable', false)))
      .toEqual({ icloudKV: [], ...both('temporarilyUnavailable', false) })
    for (const source of ['icloudKV', 'cloudKit'])
      expect(news(event(source, 'available', true)))
        .toEqual({ icloudKV: [event('icloudKV', 'available', true)], ...both('available', true) })
    // The key-value store can be in another state than CloudKit then.
    expect(news({ ...event('cloudKit', 'available', true), kvStatus: 'noAccount' }))
      .toEqual({ icloudKV: [event('icloudKV', 'noAccount', true)], ...both('available', true) })
    stop()
    expect(news(event('icloudKV', 'available', true))).toEqual({ icloudKV: [], cloudKit: [], cloudKitEncrypted: [] })
  })

  it('of CloudKit need its user looked up once, and come also when that fails', async () => {
    icloudKV.onAccountChange!(() => undefined)()
    expect(on.ckGetUserId).not.toHaveBeenCalled()
    await each(CLOUDKIT, async ({ provider }, name) => {
      on.ckGetUserId.mockRejectedValue(offline)
      const seen: AccountChangeEvent[] = []
      const stops = [provider.onAccountChange!(e => seen.push(e))]
      expect(on.ckGetUserId).toHaveBeenCalledTimes(1)
      await without('ckGetUserId', async () => {
        stops.push(provider.onAccountChange!(e => seen.push(e)))
        await Promise.resolve()
      })
      native.emit('accountChange', event('cloudKit', 'noAccount', false))
      for (const stop of stops) stop()
      expect(seen.map(e => e.provider)).toEqual([name, name])
    })
  })

  it('are not offered off Apple platforms, where nothing would ever call the listener', () => {
    for (const { provider } of Object.values(CLOUDKIT)) {
      native.setPlatform('android')
      expect(provider.onAccountChange).toBeUndefined()
      expect({ ...provider }.onAccountChange).toBeUndefined()
      native.setPlatform('ios')
      expect(provider.onAccountChange).toBeDefined()
      // It says nothing about changed records, so it does not offer to.
      expect(provider.onRemoteChange).toBeUndefined()
    }
  })
})

describe('CloudKit records', () => {
  it('are read in one native call, in the order asked for', async () => {
    await each(CLOUDKIT, async ({ provider, type, prefix, encrypted }) => {
      const record = (key: string, more = {}) => ({ key: prefix + key, ...more })
      on.ckGetRecords.mockResolvedValueOnce([
        record('b', { value: 'B', modifiedAt: 2 }), record('a', { value: 'A', modifiedAt: 1 }), record('gone'),
      ])
      const [a, b] = [{ value: 'A', modifiedAt: 1 }, { value: 'B', modifiedAt: 2 }]
      expect(await provider.multiGetWithMeta!(['a', 'gone', 'b', 'a'])).toEqual([a, null, b, a])
      const names = ['a', 'gone', 'b', 'a'].map(k => prefix + k)
      expect(on.ckGetRecords.mock.calls).toEqual([[type, names, 'RNCloudSync', encrypted]])

      on.ckGetRecords.mockResolvedValueOnce([record('a', a)])
      expect(await provider.getItemWithMeta!('a')).toEqual(a)
      // One that could not be read is an error, never an absent key.
      on.ckGetRecords.mockResolvedValueOnce([record('a', a), record('b', { code: offline.code, message: 'offline' })])
      await expect(provider.multiGet!(['a', 'b']))
        .rejects.toMatchObject({ code: offline.code, failures: [{ key: 'b' }] })
      expect(on.ckGetRecord).not.toHaveBeenCalled()
    })
  })

  it('are the same ones when a single key is read or written', async () => {
    await each(CLOUDKIT, async ({ provider, type, prefix, encrypted }) => {
      on.ckGetRecord.mockResolvedValueOnce('v')
      expect(await provider.getItem('k')).toBe('v')
      await provider.setItem('k', 'v')
      expect(on.ckGetRecord.mock.calls).toEqual([[type, `${prefix}k`, 'RNCloudSync', encrypted]])
      expect(on.ckSaveRecord.mock.calls).toEqual([[type, `${prefix}k`, 'v', 'RNCloudSync', encrypted]])
    })
  })

  it('are written and deleted in one call each, and the keys that failed are named', async () => {
    await each(CLOUDKIT, async ({ provider, type, prefix, encrypted }) => {
      on.ckSaveRecords.mockResolvedValueOnce([{ key: `${prefix}b`, ...full }])
      on.ckDeleteRecords.mockResolvedValueOnce([{ key: `${prefix}a`, ...full }])
      const names = [`${prefix}a`, `${prefix}b`]
      await expect(provider.multiSet!([['a', '1'], ['b', '2']]))
        .rejects.toMatchObject({ code: ErrorCode.QUOTA_EXCEEDED, failures: [{ key: 'b' }] })
      expect(on.ckSaveRecords.mock.calls).toEqual([[type, names, ['1', '2'], 'RNCloudSync', encrypted]])
      await expect(provider.multiRemove!(['a', 'b'])).rejects.toMatchObject({ failures: [{ key: 'a' }] })
      expect(on.ckDeleteRecords.mock.calls).toEqual([[names, 'RNCloudSync']])

      // Nothing to do is no call.
      jest.clearAllMocks()
      expect(await provider.multiGet!([])).toEqual([])
      await provider.multiSet!([])
      await provider.multiRemove!([])
      for (const method of ['ckGetRecords', 'ckSaveRecords', 'ckDeleteRecords'])
        expect(on[method]).not.toHaveBeenCalled()
    })
  })

  it('of the encrypted provider have names the plain one cannot reach', async () => {
    await cloudKit.removeItem('token')
    await cloudKitEncrypted.removeItem('token')
    expect(on.ckDeleteRecord.mock.calls).toEqual([['token', 'RNCloudSync'], ['rncs-enc.token', 'RNCloudSync']])
    on.ckListRecordNames.mockResolvedValue(['k', 'rncs-enc.secret'])
    expect(await cloudKit.getAllKeys()).toEqual(['k'])
    expect(await cloudKitEncrypted.getAllKeys()).toEqual(['secret'])

    const invalid = { code: ErrorCode.INVALID_KEY }
    await expect(cloudKit.setItem('rncs-enc.token', 'v')).rejects.toMatchObject(invalid)
    await expect(cloudKit.removeItem('rncs-enc.token')).rejects.toMatchObject(invalid)
    await expect(cloudKitEncrypted.setItem('a'.repeat(250), 'v')).rejects.toMatchObject(invalid)
    expect(on.ckDeleteRecord).toHaveBeenCalledTimes(2)
  })

  it('of single calls made in one turn go out together, and fail one by one', async () => {
    const keys = Array.from({ length: 50 }, (_, i) => `k${i}`)
    await each(CLOUDKIT, async ({ prefix }, name) => {
      const records = new Map<string, string>()
      const failures: object[] = []
      on.isAvailable.mockResolvedValue(true)
      on.ckGetUserId.mockResolvedValue('_user')
      on.ckSaveRecords.mockImplementation((_type: string, names: string[], values: string[]) => {
        names.forEach((n, i) => records.set(n, values[i]))
        return Promise.resolve(failures)
      })
      on.ckGetRecords.mockImplementation((_type: string, names: string[]) =>
        Promise.resolve(names.map(key => ({ key, value: records.get(key), modifiedAt: 1 }))))
      on.ckDeleteRecords.mockImplementation((names: string[]) => {
        for (const n of names) records.delete(n)
        return Promise.resolve([])
      })
      const store = createCloudStore({ providers: [name] })
      await Promise.all([1, 2].flatMap(n => keys.map(k => store.setItem(k, `${n}`))))
      expect(Object.fromEntries(records)).toEqual(Object.fromEntries(keys.map(k => [prefix + k, '2'])))
      expect(await Promise.all(keys.map(k => store.getItem(k)))).toEqual(keys.map(() => '2'))
      await Promise.all(keys.map(k => store.removeItem(k)))
      expect(records.size).toBe(0)
      failures.push({ key: `${prefix}k7`, ...full })
      const results = await Promise.allSettled(keys.map(k => store.setItem(k, 'v')))
      expect(results.flatMap((r, i) => (r.status === 'rejected' ? [keys[i]] : []))).toEqual(['k7'])

      const calls = (method: string): number => on[method].mock.calls.length
      expect(['ckGetRecords', 'ckDeleteRecords'].map(calls)).toEqual([1, 1])
      expect(['ckSaveRecord', 'ckGetRecord', 'ckDeleteRecord'].map(calls)).toEqual([0, 0, 0])
      // Nor is it asked who is signed in once per key.
      expect(calls('ckGetUserId') + calls('isAvailable')).toBeLessThan(12)
      store.dispose()
    })
  })
})

it('a read is refused when another account is there by the time it is answered', async () => {
  type Read = [method: string, answer: unknown, read: () => Promise<unknown>]
  const reads: Record<string, Read> = {
    'an asset': ['ckFetchAsset', '/tmp/a', () => assets.fetch({ recordName: 'r', fieldName: 'f' })],
    'a document': ['docFetch', '/tmp/a', () => icloudDocuments.fetch({ name: 'd' })],
  }
  for (const [name, { provider, prefix }] of Object.entries(CLOUDKIT)) {
    const records = [{ key: `${prefix}k`, value: 'v' }]
    Object.assign(reads, {
      [`${name}.getItem`]: ['ckGetRecord', 'v', () => provider.getItem('k')],
      [`${name}.getItemWithMeta`]: ['ckGetRecords', records, () => provider.getItemWithMeta!('k')],
      [`${name}.multiGet`]: ['ckGetRecords', records, () => provider.multiGet!(['k'])],
      [`${name}.multiGetWithMeta`]: ['ckGetRecords', records, () => provider.multiGetWithMeta!(['k'])],
      [`${name}.getAllKeys`]: ['ckListRecordNames', [`${prefix}k`], () => provider.getAllKeys()],
    } satisfies Record<string, Read>)
  }
  await each(reads, async ([method, answer, read]) => {
    // Signed out, or no telling at the moment, is not another one.
    const cases: [now: () => Promise<string | null>, code: string][] = [
      [() => Promise.resolve('bob'), ErrorCode.CANCELLED], [() => Promise.resolve('alice'), 'answered'],
      [() => Promise.resolve(null), 'answered'], [() => Promise.reject(offline), 'answered'],
    ]
    for (const [now, code] of cases) {
      on.kvGetAccountId.mockResolvedValue('alice')
      on[method].mockImplementationOnce(() => {
        on.kvGetAccountId.mockImplementation(now)
        return Promise.resolve(answer)
      })
      expect(await read().then(() => 'answered', (e: CloudSyncError) => e.code)).toBe(code)
    }
  })
})

it('icloudKV reads, writes and removes several keys with one bridge call each', async () => {
  on.kvGetItems.mockResolvedValueOnce({ a: '1' })
  expect(await icloudKV.multiGet!(['a', 'constructor'])).toEqual(['1', null])
  on.kvSetItems.mockResolvedValueOnce([{ key: 'b', ...full }])
  await expect(icloudKV.multiSet!([['a', '1'], ['b', '2']])).rejects.toMatchObject({ failures: [{ key: 'b' }] })
  expect(on.kvSetItems.mock.calls).toEqual([[['a', 'b'], ['1', '2']]])
  await icloudKV.multiRemove!(['a', 'b'])
  expect(on.kvRemoveItems.mock.calls).toEqual([[['a', 'b']]])
})

it('an absent value is null, however the bridge delivers nothing', async () => {
  // A promise resolved with nil arrives as `undefined` on the New Architecture, and as `null` on the old one.
  for (const nothing of [undefined, null]) {
    for (const method of ['kvGetItem', 'kvGetAccountId', 'ckGetRecord', 'ckFetchAsset', 'docFetch'])
      on[method].mockResolvedValue(nothing)
    expect(await icloudKV.getItem('k')).toBeNull()
    expect(await icloudKV.getAccountId!()).toBeNull()
    expect(await cloudKit.getItem('k')).toBeNull()
    expect(await cloudKitEncrypted.getItem('k')).toBeNull()
    expect(await assets.fetch({ recordName: 'r', fieldName: 'file' })).toBeNull()
    expect(await icloudDocuments.fetch({ name: 'a.txt' })).toBeNull()
  }
})

it('icloudKV off Apple platforms does what its .web build does', async () => {
  for (const os of ['android', 'web']) {
    native.setPlatform(os)
    for (const provider of [icloudKV, icloudKVWeb]) {
      expect(await provider.getAccountStatus()).toBe('couldNotDetermine')
      expect(await provider.isAvailable()).toBe(false)
      expect(await provider.getAccountId!()).toBeNull()
      // Rejections, never a synchronous throw.
      const outcomes = await Promise.allSettled([
        provider.getItem('k'), provider.setItem('k', 'v'), provider.removeItem('k'), provider.getAllKeys(),
      ])
      for (const outcome of outcomes)
        expect((outcome as { reason?: CloudSyncError }).reason).toMatchObject({ code: ErrorCode.UNSUPPORTED_PLATFORM })
    }
  }
  expect(on.kvGetAccountId).not.toHaveBeenCalled()
  native.setPlatform('ios')
  await without('kvGetAccountId', async () => expect(await icloudKV.getAccountId!()).toBeNull())
})

describe('icloudDocuments', () => {
  it('refuses a name that is none before any native call', async () => {
    for (const name of ['', '.', '..', 'a/b', '../escape', 'nul\0name', '.Report.pdf.icloud', 7 as unknown as string])
      for (const call of [
        icloudDocuments.save({ fileUri: 'file:///tmp/x', name }), icloudDocuments.fetch({ name }),
        icloudDocuments.remove(name),
      ])
        await expect(call).rejects.toMatchObject({ code: ErrorCode.INVALID_KEY })
    for (const method of ['docSave', 'docFetch', 'docRemove']) expect(on[method]).not.toHaveBeenCalled()

    on.docRemove.mockResolvedValue(true)
    expect(await icloudDocuments.remove('backup..v2.json')).toBe(true)
    expect(on.docRemove).toHaveBeenCalledWith('backup..v2.json')
  })

  it('passes a timeout on, and refuses one that is none', async () => {
    for (const timeoutMs of [NaN, -1, '1000' as unknown as number])
      await expect(icloudDocuments.fetch({ name: 'a.json', timeoutMs })).rejects.toThrow(RangeError)
    expect(on.docFetch).not.toHaveBeenCalled()
    for (const timeoutMs of [0, Infinity, undefined]) await icloudDocuments.fetch({ name: 'a.json', timeoutMs })
    expect(on.docFetch.mock.calls.map((c: unknown[]) => c[2])).toEqual([0, Infinity, 60_000])
  })
})
