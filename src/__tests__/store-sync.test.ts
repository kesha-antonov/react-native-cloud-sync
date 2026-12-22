import { batchError, CloudSyncError, ErrorCode, type CloudSyncErrorInfo } from '../errors'
import { createMemoryProvider, type MemoryProvider, type MemoryProviderOptions } from '../providers/memory'
import { resolveByModifiedAt, resolveByTimestamp } from '../resolvers'
import { createCloudStore, type CloudStore, type OutboxStorage } from '../store'
import type { DroppedWrite } from '../types'

/**
 * Ordering, account isolation and request counts of the store.
 *
 * The first half are ways an older value, or another account's, could end up on
 * top. The second half pins down how many requests an operation costs.
 */

function makeStorage(): OutboxStorage & { writes: number } {
  const map = new Map<string, string>()
  const storage = {
    writes: 0,
    getString: (k: string) => map.get(k),
    set: (k: string, v: string) => {
      storage.writes += 1
      map.set(k, v)
    },
  }
  return storage
}

function withProviders(
  providers: MemoryProvider[],
  extra: Record<string, unknown> = {}
): { store: CloudStore; storage: ReturnType<typeof makeStorage> } {
  const storage = (extra.outboxStorage as ReturnType<typeof makeStorage> | undefined) ?? makeStorage()
  const store = createCloudStore({
    providers: providers.map(p => p.name),
    outboxStorage: storage,
    availabilityTtlMs: 0,
    ...extra,
  })
  for (const p of providers) store.registerProvider(p)
  return { store, storage }
}

const memory = (name: string, options: MemoryProviderOptions = {}): MemoryProvider =>
  createMemoryProvider({ name, ...options })

const settle = (ms = 40): Promise<void> => new Promise(r => setTimeout(r, ms))

const failure = (code: ErrorCode, info: CloudSyncErrorInfo = {}): CloudSyncError =>
  new CloudSyncError(code, code, info)

describe('an older value never lands on a newer one', () => {
  it('read repair gives way to a write made after the read began', async () => {
    const v = (n: number): string => JSON.stringify({ n, updatedAt: n })
    const a = memory('a', { initial: { k: v(1) }, latencyMs: 5 })
    const b = memory('b', { initial: { k: v(0) }, latencyMs: 5 })
    const { store } = withProviders([a, b], { writeMode: 'mirror', resolve: resolveByTimestamp() })

    const read = store.getItem('k')
    const write = store.setItem('k', v(2))
    await Promise.all([read, write])
    await settle()

    expect(a.dump().k).toBe(v(2))
    expect(b.dump().k).toBe(v(2))
  })

  it('two writes in a row land in call order even when the first encodes slower', async () => {
    const a = memory('a')
    const { store } = withProviders([a], {
      codec: {
        encode: async (value: string) => {
          await settle(value === 'first' ? 20 : 0)
          return value
        },
        decode: (value: string) => value,
      },
    })

    await Promise.all([store.setItem('k', 'first'), store.setItem('k', 'second')])
    expect(a.dump().k).toBe('second')
  })

  it('a write that went elsewhere updates the one still queued for a signed-out provider', async () => {
    const a = memory('a')
    const b = memory('b')
    const { store } = withProviders([a, b])

    a.setFault('setItem', { code: ErrorCode.NETWORK_UNAVAILABLE })
    await store.setItem('k', 'v1')
    a.setFault('setItem', null)

    a.setAvailable(false)
    await store.setItem('k', 'v2')
    expect(b.dump().k).toBe('v2')

    a.setAvailable(true)
    await store.flushOutbox()
    expect(a.dump().k).toBe('v2')
  })

  it('a delete that went elsewhere turns the queued write into a delete', async () => {
    const a = memory('a')
    const b = memory('b')
    const { store } = withProviders([a, b])

    a.setFault('setItem', { code: ErrorCode.NETWORK_UNAVAILABLE })
    await store.setItem('k', 'v1')
    a.setFault('setItem', null)

    a.setAvailable(false)
    await store.removeItem('k')
    a.setAvailable(true)
    await store.flushOutbox()

    expect(await store.getItem('k')).toBeNull()
  })

  it('queues the removal of an outgrown copy when it fails for a passing reason', async () => {
    const kv = memory('icloudKV', { initial: { k: 'old' } })
    const drive = memory('googleDrive')
    const { store } = withProviders([kv, drive], {
      writeMode: 'mirror',
      tiering: { kvMaxBytes: 8, recordMaxBytes: 1000 },
    })

    kv.setFault('removeItem', { code: ErrorCode.NETWORK_UNAVAILABLE, times: 1 })
    await store.setItem('k', 'a value too large for kv')
    expect(store.pendingWrites()).toMatchObject([{ provider: 'icloudKV', key: 'k', value: null }])

    await store.flushOutbox()
    expect(await store.getItem('k')).toBe('a value too large for kv')
  })
})

describe('data of one account never reaches another', () => {
  const offline = { setItem: { code: ErrorCode.NETWORK_UNAVAILABLE } }

  it('drops the queue on an account switch without the app having subscribed', async () => {
    const a = memory('a', { faults: offline })
    const { store } = withProviders([a])
    await store.setItem('k', 'theirs')

    a.emitAccountChange({ identityChanged: true })
    expect(store.pendingWrites()).toHaveLength(0)
  })

  it('does not queue a write that fails after the account changed under it', async () => {
    const a = memory('a', { faults: offline, latencyMs: 20 })
    const { store } = withProviders([a])

    const write = store.setItem('k', 'theirs').catch((e: unknown) => e)
    await settle(5)
    a.emitAccountChange({ identityChanged: true })
    await write

    expect(store.pendingWrites()).toHaveLength(0)
  })

  it('does not send a write whose account left while it was being encoded', async () => {
    const a = memory('a')
    const { store } = withProviders([a], {
      codec: {
        encode: async (value: string) => {
          await settle(20)
          return value
        },
        decode: (value: string) => value,
      },
    })

    const write = store.setItem('k', 'theirs')
    await settle(5)
    a.emitAccountChange({ identityChanged: true })

    await expect(write).rejects.toMatchObject({ code: ErrorCode.CANCELLED })
    expect(a.dump()).toEqual({})
  })

  it('drops a queued write when another account signed in while the app was closed', async () => {
    const outboxStorage = makeStorage()
    const before = memory('a', { faults: offline, accountId: 'alice', latencyMs: 1 })
    const first = withProviders([before], { outboxStorage })
    await first.store.setItem('k', 'theirs')
    first.store.dispose()

    const after = memory('a', { accountId: 'bob' })
    const { store } = withProviders([after], { outboxStorage })
    const result = await store.flushOutbox()

    expect(after.dump()).toEqual({})
    expect(result.dropped).toMatchObject([{ reason: 'accountChanged', entry: { key: 'k' } }])
  })

  it('holds a marked write while the account cannot be told', async () => {
    const a = memory('a', { faults: offline, accountId: 'alice', latencyMs: 1 })
    const { store } = withProviders([a])
    await store.setItem('k', 'v')
    a.setFault('setItem', null)

    a.setAccountId(null)
    expect(await store.flushOutbox()).toMatchObject({ drained: 0, remaining: 1 })
    a.setAccountId('alice')
    expect(await store.flushOutbox()).toMatchObject({ drained: 1, remaining: 0 })
  })
})

describe('failures are reported, not hidden', () => {
  it('multiGet rejects with the provider error instead of reporting the keys absent', async () => {
    const a = memory('a', { faults: { getItem: { code: ErrorCode.RATE_LIMITED } } })
    const b = memory('b', { initial: { here: '1' } })
    const { store } = withProviders([a, b])

    expect(await store.multiGet(['here'])).toEqual([['here', '1']])
    await expect(store.multiGet(['here', 'gone'])).rejects.toMatchObject({ code: ErrorCode.RATE_LIMITED })
  })

  it('clear does not report success when one provider could not list its keys', async () => {
    const a = memory('a', { initial: { x: '1' } })
    const b = memory('b', { initial: { y: '1' }, faults: { getAllKeys: { code: ErrorCode.NETWORK_UNAVAILABLE } } })
    const { store } = withProviders([a, b])

    await expect(store.clear()).rejects.toMatchObject({ code: ErrorCode.NETWORK_UNAVAILABLE })
    expect(a.dump()).toEqual({})
  })

  it('one throwing listener does not silence the next', () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    const a = memory('a')
    const { store } = withProviders([a])
    const heard = jest.fn()
    store.onRemoteChange(() => {
      throw new Error('app bug')
    })
    store.onRemoteChange(heard)

    try {
      a.emitRemoteChange({ keys: ['k'] })
    }
    finally {
      log.mockRestore()
    }
    expect(heard).toHaveBeenCalledTimes(1)
  })

  it('being offline does not use up a queued write\'s attempts', async () => {
    const a = memory('a', { faults: { setItem: { code: ErrorCode.NETWORK_UNAVAILABLE } } })
    const { store } = withProviders([a], { outboxMaxAttempts: 2 })
    await store.setItem('k', 'v')

    const clock = jest.spyOn(Date, 'now')
    try {
      for (let i = 0; i < 5; i += 1) {
        clock.mockReturnValue(store.pendingWrites()[0].nextAttemptAt + 1)
        await store.flushOutbox()
      }
    }
    finally {
      clock.mockRestore()
    }
    expect(store.pendingWrites()).toHaveLength(1)
  })
})

describe('batches', () => {
  it('sends a repeated key once, with its last value', async () => {
    const a = memory('a')
    const sent = jest.spyOn(a, 'multiSet')
    const { store } = withProviders([a])

    await store.multiSet([['k', '1'], ['other', 'x'], ['k', '2']])
    expect(sent).toHaveBeenCalledWith([['k', '2'], ['other', 'x']])
    expect(await store.multiGet(['k', 'k'])).toEqual([['k', '2'], ['k', '2']])
  })

  it('queues only the keys of a batch that failed', async () => {
    const a = memory('a')
    a.multiSet = () => Promise.reject(batchError([
      { key: 'bad', error: failure(ErrorCode.RATE_LIMITED) },
    ]))
    const { store } = withProviders([a])

    await store.multiSet([['good', '1'], ['bad', '2']])
    expect(store.pendingWrites().map(e => e.key)).toEqual(['bad'])
  })

  it('drains the outbox in one batch and one rewrite, not one per entry', async () => {
    const a = memory('a', { faults: { setItem: { code: ErrorCode.NETWORK_UNAVAILABLE } } })
    const { store, storage } = withProviders([a])
    for (let i = 0; i < 40; i += 1) await store.setItem(`k${i}`, 'v')
    a.setFault('setItem', null)

    const requests = a.calls.setItem
    const writes = storage.writes
    expect(await store.flushOutbox()).toMatchObject({ drained: 40, remaining: 0 })
    expect(a.calls.setItem - requests).toBe(1)
    expect(storage.writes - writes).toBe(1)
  })

  it('one bad record does not hold back the rest of a queued batch', async () => {
    const dropped: DroppedWrite[] = []
    const a = memory('a', { faults: { setItem: { code: ErrorCode.NETWORK_UNAVAILABLE } } })
    const { store } = withProviders([a], { onDropped: (d: DroppedWrite) => dropped.push(d) })
    for (const key of ['x', 'bad', 'y']) await store.setItem(key, 'v')

    a.setFault('setItem', { code: ErrorCode.INVALID_KEY, only: k => k === 'bad' })
    await store.flushOutbox()

    expect(Object.keys(a.dump()).sort()).toEqual(['x', 'y'])
    expect(dropped.map(d => d.entry.key)).toEqual(['bad'])
  })

  it('stops a flush after the first failure to connect', async () => {
    const a = memory('a', { faults: { setItem: { code: ErrorCode.NETWORK_UNAVAILABLE } } })
    const { store } = withProviders([a])
    await store.multiSet(Array.from({ length: 250 }, (_, i) => [`k${i}`, 'v'] as [string, string]))

    const before = a.calls.setItem
    await store.flushOutbox()
    expect(a.calls.setItem - before).toBe(1)
    expect(store.pendingWrites()).toHaveLength(250)
  })

  it('migrate copies in batches', async () => {
    const initial = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, 'v']))
    const a = memory('a', { initial })
    const b = memory('b')
    const { store } = withProviders([a, b])

    const result = await store.migrate({ from: 'a', to: 'b' })
    expect(result.copied).toHaveLength(100)
    expect(b.dump()).toEqual(initial)
    expect(b.calls.setItem).toBe(2)
  })
})

describe('latency', () => {
  it('a resolving read asks every provider at once', async () => {
    const names = ['a', 'b', 'c']
    let active = 0
    let peak = 0
    const providers = names.map((name) => {
      const p = memory(name)
      p.getItemWithMeta = async () => {
        active += 1
        peak = Math.max(peak, active)
        await settle(5)
        active -= 1
        return null
      }
      return p
    })
    const { store } = withProviders(providers, { resolve: resolveByModifiedAt() })
    await store.getItem('k')
    expect(peak).toBe(3)
  })

  it('a burst of operations shares one availability probe', async () => {
    const a = memory('a', { latencyMs: 2 })
    const probe = jest.fn(async () => {
      await settle(5)
      return true
    })
    a.isAvailable = probe
    const { store } = withProviders([a], { availabilityTtlMs: 3000 })

    await Promise.all(['x', 'y', 'z'].map(k => store.getItem(k)))
    expect(probe).toHaveBeenCalledTimes(1)
  })

  it('does not remember a probe answer from before an account change', async () => {
    const a = memory('a', { initial: { k: 'v' } })
    let answer: (ok: boolean) => void = () => undefined
    const probe = jest.fn(() => new Promise<boolean>((resolve) => {
      answer = resolve
    }))
    a.isAvailable = probe
    const { store } = withProviders([a], { availabilityTtlMs: 60_000 })

    const early = store.getItem('k').catch((e: unknown) => e)
    a.emitAccountChange({ status: 'available', identityChanged: true })
    answer(false)
    await early

    probe.mockResolvedValue(true)
    expect(await store.getItem('k')).toBe('v')
  })
})
