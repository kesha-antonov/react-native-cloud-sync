import { CloudSyncError, ErrorCode } from '../errors'
import { createMemoryProvider, type MemoryProvider, type MemoryProviderOptions } from '../providers/memory'
import { resolveByModifiedAt } from '../resolvers'
import { createCloudStore, type CloudStore } from '../store'

/** Interleavings that used to end with an older value stored, or none at all. */

const NAMES = ['icloudKV', 'b'] as const
const offline = { code: ErrorCode.NETWORK_UNAVAILABLE }
const big = (c: string): string => c.repeat(50)

const wait = (ms = 30): Promise<void> => new Promise(r => setTimeout(r, ms))

function setup(extra: Record<string, unknown> = {}, options: MemoryProviderOptions = {}) {
  const map = new Map<string, string>()
  const storage = { writes: 0, getString: (k: string) => map.get(k), set: (k: string, v: string) => {
    storage.writes += 1
    map.set(k, v)
  } }
  const [kv, b] = NAMES.map(name => createMemoryProvider({ name, ...options }))
  const store = createCloudStore({
    providers: [...NAMES], outboxStorage: storage, availabilityTtlMs: 0,
    tiering: { kvMaxBytes: 10, recordMaxBytes: 1_000_000 },
    ...extra,
  })
  store.registerProvider(kv)
  store.registerProvider(b)
  return { store, kv, b, storage }
}

/** Holds the provider's next `setItem` until released. */
function holdNextSet(p: MemoryProvider): { started: Promise<void>; release: () => void } {
  const original = p.setItem
  let release!: () => void
  const held = new Promise<void>((r) => {
    release = r
  })
  let start!: () => void
  const started = new Promise<void>((r) => {
    start = r
  })
  p.setItem = async (key, value) => {
    p.setItem = original
    start()
    await held
    await original(key, value)
  }
  return { started, release }
}

async function queueOffline(store: CloudStore, ps: MemoryProvider[], key: string, value: string): Promise<void> {
  for (const p of ps) p.setFault('setItem', offline)
  await store.setItem(key, value)
  for (const p of ps) p.setFault('setItem', null)
}

describe('read repair', () => {
  const mirror = { writeMode: 'mirror', resolve: resolveByModifiedAt() }

  it('gives way to a write that was already running when the read began', async () => {
    const { store, kv, b } = setup(mirror)
    kv.seed({ k: 'v1' })
    const held = holdNextSet(kv)
    const write = store.setItem('k', 'v2')
    await held.started
    expect(await store.getItem('k')).toBe('v1')
    held.release()
    await write
    await wait()
    expect([kv.dump().k, b.dump().k]).toEqual(['v2', 'v2'])
  })

  it('gives way to a queued write delivered meanwhile', async () => {
    const { store, kv, b } = setup(mirror)
    kv.seed({ k: 'v1' })
    await queueOffline(store, [kv, b], 'k', 'v2')
    const original = b.getItemWithMeta!
    b.getItemWithMeta = async (key) => {
      const seen = await original(key)
      await store.flushOutbox()
      return seen
    }
    await store.getItem('k')
    await wait()
    expect([kv.dump().k, b.dump().k]).toEqual(['v2', 'v2'])
  })

  it('drops a losing queued write for a provider the winner does not fit in', async () => {
    const { store, kv, b } = setup({ writeMode: 'mirror', resolve: () => big('w') })
    b.seed({ k: big('w') })
    await queueOffline(store, [kv, b], 'k', 'old')
    await store.getItem('k')
    await wait()
    await store.flushOutbox()
    expect(kv.dump()).toEqual({})
    expect(b.dump().k).toBe(big('w'))
  })
})

describe('the outbox', () => {
  it('delivering a large value does not evict a newer small one', async () => {
    const { store, kv, b } = setup()
    await queueOffline(store, [b], 'k', big('2'))
    const held = holdNextSet(kv)
    const write = store.setItem('k', 'v3')
    await held.started
    const flush = store.flushOutbox()
    await wait()
    held.release()
    await Promise.all([write, flush])
    expect(kv.dump().k).toBe('v3')
    expect(await store.getItem('k')).toBe('v3')
  })

  it('keeps an entry that was updated while its older value was being sent', async () => {
    const { store, kv, b } = setup()
    kv.setAvailable(false)
    await queueOffline(store, [b], 'k', 'v1')
    kv.setAvailable(true)
    const held = holdNextSet(b)
    const flush = store.flushOutbox()
    await held.started
    await store.setItem('k', 'v2')
    held.release()
    await flush
    await store.flushOutbox()
    expect(b.dump().k).toBe('v2')
  })

  it('does not delete the only stored copy for a value that is itself only queued', async () => {
    const { store, kv, b } = setup()
    kv.seed({ k: 'v0' })
    await queueOffline(store, [kv], 'k', 'v1')
    await queueOffline(store, [b], 'k', big('2'))
    b.setFault('setItem', { code: ErrorCode.QUOTA_EXCEEDED })
    await store.flushOutbox()
    expect(await store.getItem('k')).toBe('v0')
  })

  it('does not deliver an older value to a provider the newer one does not fit in', async () => {
    const { store, kv, b } = setup({ writeMode: 'mirror' })
    await queueOffline(store, [kv, b], 'k', 'v1')
    await queueOffline(store, [kv, b], 'k', big('2'))
    kv.setAvailable(false)
    await store.flushOutbox()
    kv.setAvailable(true)
    await store.flushOutbox()
    expect(await store.getItem('k')).toBe(big('2'))
  })

  it('writes the queue once per failed batch, not once per entry', async () => {
    const { store, kv, storage } = setup()
    kv.multiSet = () => Promise.reject(new CloudSyncError(ErrorCode.NETWORK_UNAVAILABLE, 'offline'))
    await store.multiSet(Array.from({ length: 50 }, (_, i) => [`k${i}`, 'v']))
    storage.writes = 0
    await store.flushOutbox()
    expect(storage.writes).toBeLessThan(3)
    expect(store.pendingWrites()).toHaveLength(50)
  })
})

describe('clear and listings', () => {
  it('a write still queued does not arrive after the clear', async () => {
    const { store, kv, b } = setup()
    await queueOffline(store, [kv], 'k', 'v')
    await store.clear()
    await store.flushOutbox()
    expect([kv.dump(), b.dump()]).toEqual([{}, {}])
  })

  it('a write still running is cleared too', async () => {
    const { store, kv } = setup({}, { latencyMs: 5 })
    const write = store.setItem('k', 'v')
    await store.clear()
    await write
    expect(kv.dump()).toEqual({})
  })

  it('works with keys saved before a stricter provider was added', async () => {
    const drive = createMemoryProvider({ name: 'googleDrive', initial: { 'settings/theme': 'dark', 'ok': '1' } })
    const cloudKit = createMemoryProvider({ name: 'cloudKit' })
    const asked = jest.spyOn(cloudKit, 'getItem')
    const store = createCloudStore({ providers: ['cloudKit', 'googleDrive'] })
    store.registerProvider(drive)
    store.registerProvider(cloudKit)

    expect(await store.getAllItems()).toEqual({ 'settings/theme': 'dark', 'ok': '1' })
    expect(asked).not.toHaveBeenCalledWith('settings/theme')
    expect((await store.clear()).removed.sort()).toEqual(['ok', 'settings/theme'])
    expect(drive.dump()).toEqual({})
  })

  const resolvers = [undefined, resolveByModifiedAt()]
  it.each(resolvers)('one unreadable copy does not fail the other keys (%#)', async (resolve) => {
    const { store, kv, b } = setup({
      resolve,
      codec: {
        encode: (v: string) => v,
        decode: (v: string) => {
          if (v === 'bad') throw new Error('cannot decrypt')
          return v
        },
      },
    })
    kv.seed({ k: 'bad' })
    b.seed({ k: 'good' })
    expect(await store.multiGet(['k', 'absent'])).toEqual([['k', 'good'], ['absent', null]])
    b.seed({})
    await expect(store.multiGet(['k'])).rejects.toBeInstanceOf(CloudSyncError)
  })
})

it('one function subscribed twice stays subscribed after one removal', () => {
  const { store, kv } = setup()
  const listener = jest.fn()
  const first = store.onRemoteChange(listener)
  store.onRemoteChange(listener)
  first()
  kv.emitRemoteChange({ keys: ['k'] })
  expect(listener).toHaveBeenCalledTimes(1)
})
