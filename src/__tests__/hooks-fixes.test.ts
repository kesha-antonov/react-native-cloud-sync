import { act, renderHook, waitFor } from '@testing-library/react-native'

import { ErrorCode } from '../errors'
import { useCloudCollection, useCloudItems, usePendingWrites } from '../hooks'
import { attachAutoFlush } from '../internal/autoFlush'
import { createMemoryProvider, type MemoryProvider } from '../providers/memory'
import { createCloudStore, type CloudStore } from '../store'

function setup(mem: MemoryProvider): CloudStore {
  const map = new Map<string, string>()
  const store = createCloudStore({
    providers: ['memory'],
    outboxStorage: { getString: k => map.get(k), set: (k, v) => void map.set(k, v) },
  })
  store.registerProvider(mem)
  return store
}

describe('useCloudItems', () => {
  it('a value that does not parse is an error, and the other keys still load', async () => {
    const store = setup(createMemoryProvider({ initial: { good: '1', bad: '{oops' } }))
    const { result } = await renderHook(() => useCloudItems<number>(store, ['good', 'bad']))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.values).toEqual({ good: 1 })
    expect(result.current.error).not.toBeNull()
  })
})

describe('useCloudCollection', () => {
  it('is loading until the values of the first listing are there', async () => {
    const store = setup(createMemoryProvider({ initial: { 'n:1': '1' }, latencyMs: 10 }))
    const seen: { loading: boolean; count: number }[] = []
    const { result } = await renderHook(() => {
      const c = useCloudCollection<number>(store, 'n:')
      seen.push({ loading: c.loading, count: Object.keys(c.values).length })
      return c
    })
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(seen.filter(s => !s.loading && s.count === 0)).toEqual([])
  })

  it('finishes loading for an empty collection', async () => {
    const store = setup(createMemoryProvider())
    const { result } = await renderHook(() => useCloudCollection(store, 'n:'))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.keys).toEqual([])
  })

  it('reports a listing that failed', async () => {
    const mem = createMemoryProvider({ faults: { getAllKeys: { code: ErrorCode.NETWORK_UNAVAILABLE } } })
    const { result } = await renderHook(() => useCloudCollection(setupOnce(mem), 'n:'))
    await waitFor(() => expect(result.current.error).toMatchObject({ code: ErrorCode.NETWORK_UNAVAILABLE }))
    expect(result.current.loading).toBe(false)

    mem.setFault('getAllKeys', null)
    await act(() => result.current.refresh())
    expect(result.current.error).toBeNull()
  })

  it('never shows the previous prefix\'s keys under a new one', async () => {
    const store = setup(createMemoryProvider({ initial: { 'a:1': '1', 'b:1': '2' }, latencyMs: 5 }))
    const seen: string[] = []
    const { result, rerender } = await renderHook(({ prefix }: { prefix: string }) => {
      const c = useCloudCollection<number>(store, prefix)
      for (const k of c.keys) if (!k.startsWith(prefix)) seen.push(k)
      return c
    }, { initialProps: { prefix: 'a:' } })
    await waitFor(() => expect(result.current.keys).toEqual(['a:1']))
    await rerender({ prefix: 'b:' })
    await waitFor(() => expect(result.current.keys).toEqual(['b:1']))
    expect(seen).toEqual([])
  })
})

let once: { mem: MemoryProvider; store: CloudStore } | null = null
function setupOnce(mem: MemoryProvider): CloudStore {
  if (once?.mem !== mem) once = { mem, store: setup(mem) }
  return once.store
}

describe('usePendingWrites', () => {
  it('does not re-render while nothing changes', async () => {
    const mem = createMemoryProvider({ faults: { setItem: { code: ErrorCode.NETWORK_UNAVAILABLE } } })
    const store = setup(mem)
    await store.setItem('k', 'v')
    let renders = 0
    const { result } = await renderHook(() => {
      renders += 1
      return usePendingWrites(store, 5)
    })
    const before = renders
    await act(() => new Promise(r => setTimeout(r, 60)))
    expect(renders).toBe(before)

    await act(() => store.setItem('other', 'v'))
    await waitFor(() => expect(result.current.pending).toHaveLength(2))
  })
})

describe('auto-flush', () => {
  it('tries what the last run left soon after start', () => {
    jest.useFakeTimers()
    try {
      const flush = jest.fn(() => Promise.resolve())
      const stop = attachAutoFlush(flush)
      jest.advanceTimersByTime(5_000)
      expect(flush).toHaveBeenCalledTimes(1)
      stop()
    }
    finally {
      jest.useRealTimers()
    }
  })
})

describe('availability', () => {
  it('notices a sign-in right away', async () => {
    const mem = createMemoryProvider({ available: false })
    const store = setup(mem)
    await expect(store.setItem('k', 'v')).rejects.toMatchObject({ code: ErrorCode.NOT_SIGNED_IN })
    mem.setAvailable(true)
    await store.setItem('k', 'v')
    expect(mem.dump()).toEqual({ k: 'v' })
  })
})
