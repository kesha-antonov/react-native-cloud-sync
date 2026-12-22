import { StrictMode, createElement } from 'react'
import { act, renderHook, waitFor } from '@testing-library/react-native'
import { CloudSyncError, ErrorCode } from '../errors'
import { useCloudItem, useCloudItems, useCloudCollection } from '../hooks'
import { CloudKitRestClient } from '../internal/cloudKitRest'
import { GoogleDriveClient } from '../internal/googleDriveRest'
import { createMemoryProvider } from '../providers/memory'
import { resolveByModifiedAt } from '../resolvers'
import { createCloudStore, type CloudStore } from '../store'

const wait = (ms = 30): Promise<void> => new Promise(r => setTimeout(r, ms))
const offline = { code: ErrorCode.NETWORK_UNAVAILABLE }
const big = (c: string, n = 50): string => c.repeat(n)

function setup(names: string[], extra: Record<string, unknown> = {}) {
  const map = new Map<string, string>()
  const ps = names.map(name => createMemoryProvider({ name }))
  const onError = jest.fn()
  const store = createCloudStore({
    providers: names, availabilityTtlMs: 0, onError,
    outboxStorage: { getString: k => map.get(k), set: (k, v) => void map.set(k, v) },
    tiering: { kvMaxBytes: 10, recordMaxBytes: 100 }, ...extra,
  })
  ps.forEach(p => store.registerProvider(p))
  return { store, ps, onError }
}

describe('store', () => {
  it('read repair does not bring back a key whose delete is still queued somewhere', async () => {
    const { store, ps: [a, b] } = setup(['a', 'b'], { writeMode: 'mirror', resolve: resolveByModifiedAt() })
    await store.setItem('k', 'v1')
    a.setFault('removeItem', offline)
    await store.removeItem('k')
    a.setFault('removeItem', null)
    await store.getItem('k')
    await wait()
    await store.flushOutbox()
    expect([a.dump(), b.dump()]).toEqual([{}, {}])
  })

  it('an older queued value does not outlive a newer write refused by that provider', async () => {
    const { store, ps: [a, b] } = setup(['a', 'b'], { writeMode: 'mirror', resolve: resolveByModifiedAt() })
    a.setFault('setItem', offline)
    await store.setItem('k', 'v1')
    a.setFault('setItem', { code: ErrorCode.QUOTA_EXCEEDED })
    await wait(5)
    await store.setItem('k', 'v2')
    a.setFault('setItem', null)
    await wait(5)
    await store.flushOutbox()
    const got = await store.getItem('k')
    await wait()
    expect([got, b.dump().k]).toEqual(['v2', 'v2'])
  })

  it('a value that outgrows the middle one of three providers reads back fresh', async () => {
    const { store } = setup(['icloudKV', 'cloudKit', 'googleDrive'])
    await store.setItem('k', big('1'))
    await store.setItem('k', big('2', 500))
    expect((await store.getItem('k'))![0]).toBe('2')
  })

  it('a flush does not send an older value while a newer write is running', async () => {
    const { store, ps: [a, b] } = setup(['a', 'b'], { resolve: resolveByModifiedAt() })
    a.setAvailable(false)
    b.setFault('setItem', offline)
    await store.setItem('k', 'v1')
    b.setFault('setItem', null)
    a.setAvailable(true)
    const original = a.setItem
    // Stored at once, answered late.
    a.setItem = async (k, v) => {
      await original(k, v)
      await wait(40)
    }
    const write = store.setItem('k', 'v2')
    await wait(10)
    await store.flushOutbox()
    await write
    const got = await store.getItem('k')
    await wait()
    expect([got, a.dump().k]).toEqual(['v2', 'v2'])
  })

  it('clear() covers a key a flush is delivering', async () => {
    const { store, ps: [a, b] } = setup(['a', 'b'])
    a.setFault('setItem', offline)
    await store.setItem('k', 'v')
    a.setFault('setItem', null)
    const set = a.setItem
    a.setItem = async (k, v) => {
      await wait(15)
      await set(k, v)
    }
    const list = b.getAllKeys
    b.getAllKeys = async () => {
      await wait(40)
      return await list()
    }
    const flush = store.flushOutbox()
    await store.clear()
    await flush
    expect(a.dump()).toEqual({})
  })

  it('read repair skips providers that cannot have the key', async () => {
    const { store, ps: [ck, drive] } = setup(['cloudKit', 'googleDrive'], { resolve: resolveByModifiedAt() })
    drive.seed({ 'a/b': '1' })
    const spy = jest.spyOn(ck, 'setItem')
    await store.getAllItems()
    await wait()
    expect(spy).not.toHaveBeenCalled()
  })

  it('a removal reaches a provider that was signed out at the time', async () => {
    const { store, ps: [a, b] } = setup(['a', 'b'], { writeMode: 'mirror' })
    a.getAccountId = () => Promise.resolve('alice')
    await store.setItem('k', 'v')
    a.setAvailable(false)
    await store.removeItem('k')
    a.setAvailable(true)
    expect(await store.getItem('k')).toBeNull()
    expect(await store.multiGet(['k'])).toEqual([['k', null]])
    expect(await store.getAllKeys()).toEqual([])
    await store.flushOutbox()
    expect([a.dump(), b.dump()]).toEqual([{}, {}])
  })

  it('that removal does not touch the data of another account', async () => {
    const { store, ps: [a] } = setup(['a', 'b'], { writeMode: 'mirror' })
    a.getAccountId = () => Promise.resolve('alice')
    await store.setItem('k', 'v')
    a.setAvailable(false)
    await store.removeItem('k')
    a.getAccountId = () => Promise.resolve('bob')
    a.setAvailable(true)
    await store.flushOutbox()
    expect(a.dump()).toEqual({ k: 'v' })
    expect(await store.getItem('k')).toBe('v')
  })

  it('removals are not queued for a provider never used here', async () => {
    const { store, ps: [a] } = setup(['a', 'b'], { writeMode: 'mirror' })
    a.setAvailable(false)
    await store.setItem('k', 'v')
    await store.removeItem('k')
    expect(store.pendingWrites()).toEqual([])
  })

  it('a provider that cannot name its account keeps removals in memory only', async () => {
    const written: string[] = []
    const { store, ps: [a] } = setup(['a', 'b'], {
      writeMode: 'mirror',
      outboxStorage: { getString: () => undefined, set: (_: string, v: string) => void written.push(v) },
    })
    delete a.getAccountId
    await store.setItem('k', 'v')
    a.setAvailable(false)
    await store.removeItem('k')
    expect(store.pendingWrites()).toMatchObject([{ key: 'k', value: null, sessionOnly: true }])
    expect(written.join('')).not.toContain('"k"')
    a.setAvailable(true)
    await store.flushOutbox()
    expect(a.dump()).toEqual({})
  })

  it('a value that outgrew a signed-out provider does not read back old', async () => {
    const { store, ps: [kv] } = setup(['icloudKV', 'cloudKit'])
    delete kv.getAccountId
    await store.setItem('k', 'small')
    kv.setAvailable(false)
    await store.setItem('k', big('2'))
    kv.setAvailable(true)
    expect(await store.getItem('k')).toBe(big('2'))
    await store.flushOutbox()
    expect(kv.dump()).toEqual({})
  })

  it('a write queued while the account cannot be asked stays with the last one known', async () => {
    const { store, ps: [a] } = setup(['a'])
    a.getAccountId = () => Promise.resolve('alice')
    await store.setItem('other', '1')
    a.reset()
    a.getAccountId = () => Promise.resolve(null)
    a.setFault('setItem', offline)
    await store.setItem('k', 'alice')
    a.setFault('setItem', null)
    a.getAccountId = () => Promise.resolve('bob')
    await store.flushOutbox()
    expect(a.dump()).toEqual({})
  })
})

describe('hooks', () => {
  const mk = (mem: ReturnType<typeof createMemoryProvider>): CloudStore => {
    const s = createCloudStore({ providers: ['memory'], outbox: false })
    s.registerProvider(mem)
    return s
  }
  const slowSet = (mem: ReturnType<typeof createMemoryProvider>, ms: number): void => {
    const set = mem.setItem
    mem.setItem = async (k, v) => {
      await wait(ms)
      await set(k, v)
    }
  }

  it('useCloudItem: away and back during a write', async () => {
    const mem = createMemoryProvider({ initial: { a: '1', b: '5' } })
    slowSet(mem, 60)
    const store = mk(mem)
    const { result, rerender } = await renderHook(
      ({ k }: { k: string }) => useCloudItem<number>(store, k),
      { initialProps: { k: 'a' } }
    )
    await waitFor(() => expect(result.current.value).toBe(1))
    let w!: Promise<void>
    await act(() => {
      w = result.current.setValue(2)
    })
    await rerender({ k: 'b' })
    await waitFor(() => expect(result.current.value).toBe(5))
    await rerender({ k: 'a' })
    await act(async () => {
      await w
      await wait(40)
    })
    expect(result.current.value).toBe(2)
  })

  it('useCloudItems: to another store and back during a write', async () => {
    const mem = createMemoryProvider({ initial: { a: '1' } })
    slowSet(mem, 60)
    const s1 = mk(mem)
    const s2 = mk(createMemoryProvider())
    const { result, rerender } = await renderHook(
      ({ s }: { s: CloudStore }) => useCloudItems<number>(s, ['a']),
      { initialProps: { s: s1 } }
    )
    await waitFor(() => expect(result.current.values.a).toBe(1))
    let w!: Promise<void>
    await act(() => {
      w = result.current.setValue('a', 2)
    })
    await rerender({ s: s2 })
    await act(() => wait(10))
    await rerender({ s: s1 })
    await act(async () => {
      await w
      await wait(40)
    })
    expect(result.current.values.a).toBe(2)
  })

  it('useCloudItem: a refused removal shows the value again', async () => {
    const mem = createMemoryProvider({
      initial: { a: '1' },
      faults: { removeItem: { code: ErrorCode.QUOTA_EXCEEDED } },
    })
    const store = mk(mem)
    const { result } = await renderHook(() => useCloudItem<number>(store, 'a'))
    await waitFor(() => expect(result.current.value).toBe(1))
    await act(async () => {
      await result.current.remove().catch(() => undefined)
      await wait(20)
    })
    expect(result.current.value).toBe(1)
  })

  const strict = {
    wrapper: ({ children }: { children?: unknown }) => createElement(StrictMode, null, children as never),
  } as never
  it('useCloudItems: loading lasts until the values of a list that grew are there', async () => {
    const store = mk(createMemoryProvider({ initial: { a: '1', b: '2' }, latencyMs: 15 }))
    const early: unknown[] = []
    const { result, rerender } = await renderHook(({ keys }: { keys: string[] }) => {
      const r = useCloudItems<number>(store, keys)
      if (!r.loading && keys.some(k => !(k in r.values))) early.push(r.values)
      return r
    }, { initialProps: { keys: ['a'] } })
    await act(() => wait(5))
    await rerender({ keys: ['a', 'b'] })
    await waitFor(() => expect(result.current.values).toEqual({ a: 1, b: 2 }))
    expect(result.current.loading).toBe(false)
    expect(early).toEqual([])
  })

  it('work under StrictMode', async () => {
    const store = mk(createMemoryProvider({ initial: { 'n:1': '1' }, latencyMs: 5 }))
    const { result } = await renderHook(
      () => [useCloudItem<number>(store, 'n:1'), useCloudCollection<number>(store, 'n:')] as const,
      strict
    )
    await waitFor(() => expect(result.current[1].values['n:1']).toBe(1))
    expect(result.current[0].value).toBe(1)
    expect(result.current[1].loading).toBe(false)
  })
})

describe('cloudkit', () => {
  const reply = (status: number, body: unknown = {}): Response => ({
    ok: status < 300, status, headers: new Headers(), text: () => Promise.resolve(JSON.stringify(body)),
  }) as unknown as Response
  it.each([
    'during request',
    'inside onAuthExpired',
  ])('an old availability check does not mark a new session signed out (%s)', async (when) => {
    let stored = 't0'
    const inside = when !== 'during request'
    const client = new CloudKitRestClient({
      containerIdentifier: 'i', apiToken: 'api', environment: 'development', getAuthToken: () => stored,
      onAuthExpired: async () => {
        if (!inside) return
        stored = 'fresh'
        void client.isReachable() // any store operation meanwhile
        await wait(10)
      },
      fetchImpl: (async (url: string, init: RequestInit) => {
        const old = url.includes('ckWebAuthToken=t0')
        await wait(10)
        if (old) return reply(421)
        const { records } = JSON.parse(init.body as string) as { records: object[] }
        return reply(200, { records: records.map(r => ({ ...r, serverErrorCode: 'NOT_FOUND' })) })
      }) as unknown as typeof fetch,
    })
    const first = client.isReachable()
    if (!inside) {
      await wait(3)
      stored = 'fresh'
    }
    await first
    expect(await client.isReachable()).toBe(true)
  })
})

it('a file replaced by a shorter one is downloaded again', async () => {
  let content = 'x'.repeat(20)
  const client = new GoogleDriveClient({
    getAccessToken: () => 't', chunkBytes: 8,
    fetchImpl: ((url: string, init: RequestInit) => {
      const res = (status: number, body: string, headers = {}): Promise<Response> =>
        Promise.resolve(new Response(body, { status, headers }))
      if (url.includes('q=')) return res(200, JSON.stringify({ files: [{ id: '1', name: 'f' }] }))
      if (url.includes('fields=size'))
        return res(200, JSON.stringify({ size: String(content.length), md5Checksum: content }))
      const [, s, e] = /bytes=(\d+)-(\d+)/.exec(new Headers(init.headers).get('Range')!)!
      if (Number(s) >= content.length) return res(416, '', { 'Content-Range': `bytes */${content.length}` })
      const range = { 'Content-Range': `bytes ${s}-${e}/${content.length}` }
      const out = res(206, content.slice(Number(s), Number(e) + 1), range)
      content = 'short'
      return out
    }) as unknown as typeof fetch,
  })
  let got = ''
  const ok = await client.downloadFile('f', { write: (b, first) => {
    got = (first ? '' : got) + String.fromCharCode(...b)
    return Promise.resolve()
  } }).catch((e: unknown) => (e as CloudSyncError).message)
  expect([ok, got]).toEqual([true, 'short'])
})
