import { useEffect } from 'react'
import { act, renderHook, waitFor } from '@testing-library/react-native'

import { ErrorCode } from '../errors'
import { useCloudCollection, useCloudItem, useCloudItems } from '../hooks'
import { createMemoryProvider, type MemoryProvider } from '../providers/memory'
import { createCloudStore, type CloudStore } from '../store'

function setup(mem: MemoryProvider): CloudStore {
  const store = createCloudStore({ providers: ['memory'], outbox: false })
  store.registerProvider(mem)
  return store
}

const wait = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))

describe('another store', () => {
  it('useCloudItems reads it, and drops the values of the one before', async () => {
    const alice = setup(createMemoryProvider({ initial: { k: '"alice"' } }))
    const bob = setup(createMemoryProvider({ initial: { k: '"bob"' }, latencyMs: 5 }))
    const shown: unknown[] = []
    const { result, rerender } = await renderHook(({ store }: { store: CloudStore }) => {
      const items = useCloudItems<string>(store, ['k'])
      if (store === bob) shown.push(items.values.k)
      return items
    }, { initialProps: { store: alice } })
    await waitFor(() => expect(result.current.values.k).toBe('alice'))
    await rerender({ store: bob })
    await waitFor(() => expect(result.current.values.k).toBe('bob'))
    expect(shown.at(-1)).toBe('bob')
    expect(result.current.loading).toBe(false)
  })

  it('useCloudItem does not keep the old value when the new store cannot be read', async () => {
    const alice = setup(createMemoryProvider({ initial: { k: '"alice"' } }))
    const bob = setup(createMemoryProvider({ faults: { getItem: { code: ErrorCode.NETWORK_UNAVAILABLE } } }))
    const { result, rerender } = await renderHook(
      ({ store }: { store: CloudStore }) => useCloudItem<string>(store, 'k'),
      { initialProps: { store: alice } }
    )
    await waitFor(() => expect(result.current.value).toBe('alice'))
    await rerender({ store: bob })
    await waitFor(() => expect(result.current.error).not.toBeNull())
    expect(result.current.value).toBeNull()
  })
})

describe('a remote event during a write', () => {
  it('useCloudItem ends up with the written value', async () => {
    const mem = createMemoryProvider({ initial: { k: '1' }, latencyMs: 10 })
    const store = setup(mem)
    const { result } = await renderHook(() => useCloudItem<number>(store, 'k'))
    await waitFor(() => expect(result.current.value).toBe(1))
    await act(async () => {
      const write = result.current.setValue(2)
      mem.emitRemoteChange({ keys: ['k'] })
      await write
      await wait(40)
    })
    expect(result.current.value).toBe(2)
  })

  it('useCloudItems ends up with the written value', async () => {
    const mem = createMemoryProvider({ initial: { k: '1' }, latencyMs: 10 })
    const store = setup(mem)
    const { result } = await renderHook(() => useCloudItems<number>(store, ['k']))
    await waitFor(() => expect(result.current.values.k).toBe(1))
    await act(async () => {
      const write = result.current.setValue('k', 2)
      mem.emitRemoteChange({ keys: ['k'] })
      await write
      await wait(40)
    })
    expect(result.current.values.k).toBe(2)
  })

  it('does not show a spinner', async () => {
    const mem = createMemoryProvider({ initial: { k: '1' } })
    const store = setup(mem)
    const loading: boolean[] = []
    const { result } = await renderHook(() => {
      const item = useCloudItem<number>(store, 'k')
      loading.push(item.loading)
      return item
    })
    await waitFor(() => expect(result.current.loading).toBe(false))
    loading.length = 0
    mem.seed({ k: '2' })
    await act(async () => {
      mem.emitRemoteChange({ keys: ['k'] })
      await wait(10)
    })
    expect(result.current.value).toBe(2)
    expect(loading).not.toContain(true)
  })
})

it('a failed write is not reported under the next key', async () => {
  const mem = createMemoryProvider({ latencyMs: 10, faults: { setItem: { code: ErrorCode.QUOTA_EXCEEDED } } })
  const store = setup(mem)
  const { result, rerender } = await renderHook(
    ({ k }: { k: string }) => useCloudItem<number>(store, k), { initialProps: { k: 'a' } }
  )
  await waitFor(() => expect(result.current.loading).toBe(false))
  let write!: Promise<void>
  await act(() => {
    write = result.current.setValue(1).catch(() => undefined)
  })
  await rerender({ k: 'b' })
  await act(async () => {
    await write
    await wait(30)
  })
  expect(result.current.error).toBeNull()
  expect(result.current.value).toBeNull()
})

describe('useCloudCollection', () => {
  it('refresh can be an effect dependency', async () => {
    const store = setup(createMemoryProvider({ initial: { 'n:1': '1' } }))
    let runs = 0
    await renderHook(() => {
      const { refresh } = useCloudCollection<number>(store, 'n:')
      useEffect(() => {
        runs += 1
        if (runs < 50) void refresh()
      }, [refresh])
    })
    await act(() => wait(50))
    expect(runs).toBe(1)
  })

  it('a remove that outlives its prefix leaves the next one alone', async () => {
    const store = setup(createMemoryProvider({ initial: { 'a:1': '1', 'b:1': '2' }, latencyMs: 10 }))
    const { result, rerender } = await renderHook(
      ({ prefix }: { prefix: string }) => useCloudCollection<number>(store, prefix),
      { initialProps: { prefix: 'a:' } }
    )
    await waitFor(() => expect(result.current.keys).toEqual(['a:1']))
    let removal!: Promise<void>
    await act(() => {
      removal = result.current.remove('a:1')
    })
    await rerender({ prefix: 'b:' })
    await act(async () => {
      await removal
      await wait(40)
    })
    expect(result.current.keys).toEqual(['b:1'])
  })

  it('a key set again while it is being removed stays', async () => {
    const store = setup(createMemoryProvider({ initial: { 'n:1': '1' }, latencyMs: 10 }))
    const { result } = await renderHook(() => useCloudCollection<number>(store, 'n:'))
    await waitFor(() => expect(result.current.keys).toEqual(['n:1']))
    await act(async () => {
      await Promise.all([result.current.remove('n:1'), result.current.setValue('n:1', 2)])
    })
    expect(result.current.keys).toEqual(['n:1'])
    expect(result.current.values['n:1']).toBe(2)
  })

  it('a listing made while a key is being created does not lose it', async () => {
    const mem = createMemoryProvider({ latencyMs: 10 })
    const store = setup(mem)
    const { result } = await renderHook(() => useCloudCollection<number>(store, 'n:'))
    await waitFor(() => expect(result.current.loading).toBe(false))
    const list = mem.getAllKeys
    mem.getAllKeys = () => Promise.resolve([])
    await act(async () => {
      const write = result.current.setValue('n:1', 1)
      await result.current.refresh()
      mem.getAllKeys = list
      await write
    })
    expect(result.current.keys).toEqual(['n:1'])
  })

  it('a key that could not be removed comes back', async () => {
    const mem = createMemoryProvider({
      initial: { 'n:1': '1' }, faults: { removeItem: { code: ErrorCode.QUOTA_EXCEEDED } },
    })
    const store = setup(mem)
    const { result } = await renderHook(() => useCloudCollection<number>(store, 'n:'))
    await waitFor(() => expect(result.current.values['n:1']).toBe(1))
    await act(async () => {
      await expect(result.current.remove('n:1')).rejects.toMatchObject({ code: ErrorCode.QUOTA_EXCEEDED })
      await wait(20)
    })
    expect(result.current.keys).toEqual(['n:1'])
    expect(result.current.values['n:1']).toBe(1)
  })
})
