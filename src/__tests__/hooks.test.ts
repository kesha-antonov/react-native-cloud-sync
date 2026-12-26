import { Activity, createElement, StrictMode, type ReactNode } from 'react'
import { act, renderHook } from '@testing-library/react-native'

import { batchError, CloudSyncError, ErrorCode } from '../errors'
import {
  useAccountStatus, useCloudCollection, useCloudItem, useCloudItems, usePendingWrites, useQuota, useRemoteChange,
} from '../hooks'
import type { CloudStore } from '../store'
import type { CloudProvider } from '../types'
import { each } from './fakes'
import { ended, HOOKS, nothingNew, pass, shown, slowStore, tapped } from './hooks-helpers'

const { NETWORK_UNAVAILABLE, PAYLOAD_TOO_LARGE, QUOTA_EXCEEDED, UNKNOWN } = ErrorCode

jest.useFakeTimers()

describe('every hook for values', () => {
  it('shows what is stored, and writes and removes it', async () => {
    await each(HOOKS, async (useOne) => {
      const { mem, store } = slowStore({ initial: { 'n:1': '"old"' } })
      const renders: unknown[] = []
      const { result } = await renderHook(() => {
        const one = useOne(store)
        renders.push(shown(one))
        return one
      })
      const { refresh } = result.current
      expect(renders[0]).toEqual({ value: null, loading: true, error: null })
      await pass()
      expect(shown(result.current)).toEqual({ value: 'old', loading: false, error: null })

      // On screen at once, whenever it gets into the cloud.
      await act(() => void result.current.setValue('new'))
      expect(shown(result.current)).toEqual({ value: 'new', loading: false, error: null })
      expect(mem.dump()).toEqual({ 'n:1': '"old"' })
      await pass()
      expect(mem.dump()).toEqual({ 'n:1': '"new"' })

      await act(() => void result.current.remove())
      expect(shown(result.current)).toEqual({ value: null, loading: false, error: null })
      await pass()
      expect(mem.dump()).toEqual({})
      // An effect that depends on it would run after every render otherwise.
      expect(result.current.refresh).toBe(refresh)
    })
  })

  it('reads and writes the format of the app, as the last render has it', async () => {
    await each(HOOKS, async (useOne) => {
      const { mem, store } = slowStore({ initial: { 'n:1': '#old' } })
      const { result, rerender } = await renderHook(({ mark }: { mark: string }) => useOne(store, {
        parse: raw => raw.replace(mark, ''), serialize: value => mark + value,
      }), { initialProps: { mark: '#' } })
      await pass()
      expect(result.current.value).toBe('old')

      await rerender({ mark: '$' })
      await ended(() => result.current.setValue('new'))
      expect(mem.dump()).toEqual({ 'n:1': '$new' })
      await ended(() => result.current.refresh())
      expect(result.current.value).toBe('new')

      // `parse` is not asked about a key that is not there.
      await ended(() => result.current.remove())
      await ended(() => result.current.refresh())
      expect(shown(result.current)).toEqual({ value: null, loading: false, error: null })
    })
  })

  it('keeps what is on screen when something fails, and says what', async () => {
    await each(HOOKS, async (useOne) => {
      const { mem, store } = slowStore({ initial: { 'n:1': '"old"' } })
      const { result } = await renderHook(() => useOne(store))
      await pass()

      mem.setFault('getItem', { code: NETWORK_UNAVAILABLE })
      const before = mem.calls.getItem
      await act(() => void result.current.refresh())
      expect(result.current.loading).toBe(true)
      await pass()
      expect(shown(result.current)).toEqual({ value: 'old', loading: false, error: NETWORK_UNAVAILABLE })
      expect(mem.calls.getItem - before).toBe(1)
      mem.setFault('getItem', null)
      await ended(() => result.current.refresh())
      expect(shown(result.current)).toEqual({ value: 'old', loading: false, error: null })

      mem.setFault('setItem', { code: QUOTA_EXCEEDED })
      expect(await ended(() => result.current.setValue('new'))).toBe(QUOTA_EXCEEDED)
      expect(shown(result.current)).toEqual({ value: 'new', loading: false, error: QUOTA_EXCEEDED })
      // What could not be removed is still there.
      mem.setFault('removeItem', { code: QUOTA_EXCEEDED })
      expect(await ended(() => result.current.remove())).toBe(QUOTA_EXCEEDED)
      expect(shown(result.current)).toEqual({ value: 'old', loading: false, error: QUOTA_EXCEEDED })

      // Kept, and sent once there is a connection. That is no failure.
      mem.setFault('setItem', { code: NETWORK_UNAVAILABLE })
      expect(await ended(() => result.current.setValue('newer'))).toBeUndefined()
      await ended(() => result.current.refresh())
      expect(shown(result.current)).toEqual({ value: 'newer', loading: false, error: null })
      expect(store.pendingWrites()).toMatchObject([{ key: 'n:1', value: '"newer"' }])
    })
  })

  it('follows other devices, and shows no spinner for it', async () => {
    const events = {
      'its key among others': { keys: ['other', 'n:1'], watch: true, follows: true },
      'no key at all': { keys: [], watch: true, follows: true },
      'another key': { keys: ['other'], watch: true, follows: false },
      'its key, with watch off': { keys: ['n:1'], watch: false, follows: false },
    }
    await each(HOOKS, (useOne, name) => each(events, async ({ keys, watch, follows }) => {
      const { mem, store } = slowStore({ initial: { 'n:1': '"old"' } })
      const loading: boolean[] = []
      const { result } = await renderHook(() => {
        const one = useOne(store, { watch })
        loading.push(one.loading)
        return one
      })
      await pass()
      loading.length = 0
      const { getItem, getAllKeys } = mem.calls
      mem.seed({ 'n:1': '"new"' })
      await act(() => mem.emitRemoteChange({ keys }))
      await pass()
      expect(result.current.value).toBe(follows ? 'new' : 'old')
      expect(loading).not.toContain(true)
      expect(mem.calls).toMatchObject({
        getItem: getItem + (follows ? 1 : 0),
        getAllKeys: getAllKeys + (follows && name === 'useCloudCollection' ? 1 : 0),
      })
    }))
  })

  it('shows what has changed while its screen was hidden, without a spinner', async () => {
    await each(HOOKS, async (useOne) => {
      const { mem, store } = slowStore({ initial: { 'n:1': '"old"' } })
      const mode = tapped<'visible' | 'hidden'>('visible')
      const wrapper = ({ children }: { children: ReactNode }) => createElement(Activity, { mode: mode.use(), children })
      const loading: boolean[] = []
      const { result } = await renderHook(() => {
        const one = useOne(store)
        loading.push(one.loading)
        return one
      }, { wrapper })
      await pass()
      await mode.tap('hidden')
      mem.seed({ 'n:1': '"new"' })
      await act(() => mem.emitRemoteChange({ keys: ['n:1'] }))
      loading.length = 0
      await mode.tap('visible')
      await pass()
      expect(shown(result.current)).toEqual({ value: 'new', loading: false, error: null })
      expect(loading).not.toContain(true)
    })
  })

  it('works under StrictMode, which has every effect run twice', async () => {
    await each(HOOKS, async (useOne) => {
      const { store } = slowStore({ initial: { 'n:1': '"old"' } })
      const { result } = await renderHook(() => useOne(store), { wrapper: StrictMode })
      await pass()
      expect(shown(result.current)).toEqual({ value: 'old', loading: false, error: null })
      await ended(() => result.current.setValue('new'))
      expect(shown(result.current)).toEqual({ value: 'new', loading: false, error: null })
    })
  })

  it('shows what was written last, not an answer from before it or from meanwhile', async () => {
    const cases = {
      'slow reads': { read: 30, write: 10, fault: null },
      'slow reads that fail': { read: 30, write: 10, fault: { code: NETWORK_UNAVAILABLE, times: 1 } },
      'slow writes': { read: 10, write: 30, fault: null },
    }
    await each(HOOKS, useOne => each(cases, async ({ read, write, fault }) => {
      const { mem, store, takes } = slowStore({ initial: { 'n:1': '"old"' } })
      Object.assign(takes, { getItem: read, multiGet: read, getAllKeys: read, setItem: write })
      mem.setFault('getItem', fault)
      const { result } = await renderHook(() => useOne(store))
      // The first answer is still on its way.
      await act(() => void result.current.setValue('new'))
      await pass()
      expect(shown(result.current)).toEqual({ value: 'new', loading: false, error: null })

      mem.setFault('getItem', null)
      const { getItem } = mem.calls
      await act(() => void result.current.setValue('newer'))
      await act(() => mem.emitRemoteChange({ keys: ['n:1'] }))
      takes.setItem += 20
      await act(() => void result.current.setValue('newest'))
      await pass()
      expect(shown(result.current)).toEqual({ value: 'newest', loading: false, error: null })
      // The event is not forgotten: what it was about is read when the writes are done.
      expect(mem.calls.getItem).toBe(getItem + 1)
    }))
  })
})

describe('useCloudItem', () => {
  it('shows nothing of one key under the name of another', async () => {
    const { mem, store, takes } = slowStore({ initial: { a: '"A"', b: '"B"' } })
    const key = tapped('a')
    const { result } = await renderHook(() => useCloudItem<string>(store, key.use(), { initialValue: 'none' }))
    await pass()
    await nothingNew(mem)
    mem.setFault('getItem', { code: UNKNOWN })
    await key.tap('b')
    await pass()
    expect(shown(result.current)).toEqual({ value: 'none', loading: false, error: UNKNOWN })
    mem.setFault('getItem', null)
    await key.tap('a')
    await pass()

    mem.setFault('setItem', { code: QUOTA_EXCEEDED })
    await ended(() => result.current.setValue('A 2'))
    expect(shown(result.current)).toEqual({ value: 'A 2', loading: false, error: QUOTA_EXCEEDED })

    // One more, which fails when the other key is on screen.
    takes.setItem = 50
    await act(() => void result.current.setValue('A 3').catch(() => undefined))
    await key.tap('b')
    expect(shown(result.current)).toEqual({ value: 'none', loading: true, error: null })
    await pass()
    expect(shown(result.current)).toEqual({ value: 'B', loading: false, error: null })

    // Away and back while a write is on its way.
    mem.setFault('setItem', null)
    await act(() => void result.current.setValue('B 2'))
    await key.tap('a')
    await key.tap('b')
    await pass()
    expect(result.current.value).toBe('B 2')
  })
})

describe('useCloudItems', () => {
  it('asks for all its keys at once, and later only for what is new or has changed', async () => {
    const { mem, store } = slowStore({ initial: { a: '1', b: '2', c: '3' } })
    const asked = jest.spyOn(mem, 'multiGet')
    const { result, rerender } = await renderHook(
      ({ keys }: { keys: string[] }) => useCloudItems<number>(store, keys), { initialProps: { keys: ['a', 'b', 'x'] } }
    )
    await pass()
    expect(shown(result.current)).toEqual({ values: { a: 1, b: 2, x: null }, loading: false, error: null })

    await rerender({ keys: ['a', 'c'] })
    expect(result.current.loading).toBe(false)
    await pass()
    expect(result.current.values).toEqual({ a: 1, c: 3 })

    await act(() => mem.emitRemoteChange({ keys: ['a', 'b'] }))
    await pass()
    expect(asked.mock.calls).toEqual([[['a', 'b', 'x']], [['c']], [['a']]])

    const { result: none } = await renderHook(() => useCloudItems<number>(store, []))
    expect(shown(none.current)).toEqual({ values: {}, loading: false, error: null })
  })

  it('keeps requests apart that are on their way together', async () => {
    const { mem, store, takes } = slowStore({ initial: { a: '1', b: '2', c: '3' } })
    const { result, rerender } = await renderHook(
      ({ keys }: { keys: string[] }) => useCloudItems<number>(store, keys), { initialProps: { keys: ['a', 'b'] } }
    )
    // Nobody asks for `b` any more when its value comes, and the rest is still to come.
    takes.multiGet = 30
    await rerender({ keys: ['a', 'c'] })
    await pass(20)
    expect(shown(result.current)).toEqual({ values: {}, loading: true, error: null })
    await pass()
    expect(shown(result.current)).toEqual({ values: { a: 1, c: 3 }, loading: false, error: null })

    mem.seed({ a: '10', c: '30' })
    await act(() => mem.emitRemoteChange({ keys: ['a'] }))
    await act(() => mem.emitRemoteChange({ keys: ['c'] }))
    await pass()
    expect(result.current.values).toEqual({ a: 10, c: 30 })
  })

  it('shows the other keys when one cannot be read, and so does useCloudCollection', async () => {
    const tooLarge = batchError([{ key: 'b', error: new CloudSyncError(PAYLOAD_TOO_LARGE, 'b is large') }])
    const alsoLarge = batchError([{ key: 'a', error: new CloudSyncError(PAYLOAD_TOO_LARGE, 'a is large') }])
    await each<{ b: string; failures: { a?: CloudSyncError; b?: CloudSyncError }; code: ErrorCode }>({
      'a value that does not parse': { b: '{oops', failures: {}, code: UNKNOWN },
      'a value that is refused': { b: '2', failures: { b: tooLarge }, code: PAYLOAD_TOO_LARGE },
      // By a store that names one of them at a time.
      'more than one': { b: '2', failures: { b: tooLarge, a: alsoLarge }, code: PAYLOAD_TOO_LARGE },
    }, async ({ b, failures, code }) => {
      const { store } = slowStore({ initial: { a: '1', b, c: '3' } })
      const read = store.multiGet
      store.multiGet = (keys) => {
        const refused = [failures.b, failures.a].find(e => e?.failures?.some(({ key }) => keys.includes(key)))
        return refused == null ? read(keys) : Promise.reject(refused)
      }
      const { result, rerender } = await renderHook(({ keys, prefix }: { keys: string[]; prefix: string }) => ({
        items: useCloudItems<number>(store, keys),
        all: useCloudCollection<number>(store, prefix),
      }), { initialProps: { keys: ['a', 'b', 'c'], prefix: '' } })
      await pass()
      const rest = { values: 'a' in failures ? { c: 3 } : { a: 1, c: 3 }, loading: false, error: code }
      expect(shown(result.current.items)).toEqual(rest)
      expect(shown(result.current.all)).toEqual({ ...rest, keys: ['a', 'b', 'c'] })

      // The error goes with what it was about.
      await rerender({ keys: [], prefix: 'none:' })
      await pass()
      const nothing = { values: {}, loading: false, error: null }
      expect(shown(result.current.items)).toEqual(nothing)
      expect(shown(result.current.all)).toEqual({ ...nothing, keys: [] })
    })
  })
})

it('a key named like a part of every object is one like the others', async () => {
  const names = ['constructor', '__proto__']
  const { store } = slowStore({ initial: Object.fromEntries(names.map(name => [name, '{"isAdmin":true}'])) })
  const { result } = await renderHook(() => ({
    items: useCloudItems<object>(store, names), all: useCloudCollection<object>(store, ''),
  }))
  await pass()
  for (const { values, loading } of Object.values(result.current)) {
    expect(loading).toBe(false)
    expect(Object.entries(values)).toEqual(names.map(name => [name, { isAdmin: true }]))
    expect((values as { isAdmin?: true }).isAdmin).toBeUndefined()
  }
})

describe('useCloudCollection', () => {
  it('lists what is under its prefix, and what is added and removed here and elsewhere', async () => {
    const { mem, store } = slowStore({ initial: { 'n:1': '1', 'n:2': '2', 'x': '0' } })
    const loaded: unknown[] = []
    const { result } = await renderHook(() => {
      const notes = useCloudCollection<number>(store, 'n:')
      if (!notes.loading) loaded.push(shown(notes))
      return { notes, none: useCloudCollection<number>(store, 'none:') }
    })
    await pass()
    // An empty list means that there is nothing, not that nothing is known yet.
    expect(loaded[0]).toEqual({ keys: ['n:1', 'n:2'], values: { 'n:1': 1, 'n:2': 2 }, loading: false, error: null })
    expect(shown(result.current.none)).toEqual({ keys: [], values: {}, loading: false, error: null })

    await act(() => {
      void result.current.notes.setValue('n:1', 10)
      void result.current.notes.setValue('n:3', 30)
      void result.current.notes.setValue('y', 0)
    })
    expect(result.current.notes.keys).toEqual(['n:1', 'n:2', 'n:3'])
    // For an app that goes through the values, no row jumps because it was edited.
    expect(Object.keys(result.current.notes.values)).toEqual(['n:1', 'n:2', 'n:3'])
    await act(() => void result.current.notes.remove('n:2'))
    expect(result.current.notes).toMatchObject({ keys: ['n:1', 'n:3'], values: { 'n:1': 10, 'n:3': 30 } })
    await pass()
    expect(mem.dump()).toEqual({ 'n:1': '10', 'n:3': '30', 'x': '0', 'y': '0' })

    // What was done here is over, so the same keys are up to the other device now.
    mem.seed({ 'n:1': '10', 'n:2': '20' })
    await act(() => mem.emitRemoteChange({ keys: ['n:2', 'n:3'] }))
    await pass()
    const { keys, values } = result.current.notes
    expect({ keys, values }).toEqual({ keys: ['n:1', 'n:2'], values: { 'n:1': 10, 'n:2': 20 } })
  })

  it('does not lose a change to a listing that has not seen it', async () => {
    await each({
      'an answer from before the change': { slow: { getAllKeys: 30 }, fault: null },
      'an answer during the change': {
        slow: { setItem: 30, removeItem: 30 }, fault: { code: NETWORK_UNAVAILABLE, times: 1 },
      },
    }, async ({ slow, fault }) => {
      const { mem, store, takes } = slowStore({ initial: { 'n:1': '1', 'n:2': '2' } })
      Object.assign(takes, slow)
      const { result } = await renderHook(() => useCloudCollection<number>(store, 'n:'))
      await act(() => {
        void result.current.setValue('n:3', 3)
        void result.current.setValue('x', 0)
        void result.current.remove('n:1')
      })
      await pass()
      expect(result.current.keys).toEqual(['n:2', 'n:3'])

      // Written again while it is being removed.
      await act(() => {
        void result.current.remove('n:2')
        void result.current.setValue('n:2', 20)
        void result.current.refresh()
      })
      await pass()
      expect(result.current).toMatchObject({ keys: ['n:3', 'n:2'], values: { 'n:2': 20, 'n:3': 3 } })

      // Of two listings the one that was asked for last counts, whatever comes of the other.
      takes.getAllKeys = 50
      mem.setFault('getAllKeys', fault)
      await act(() => void result.current.refresh())
      takes.getAllKeys = 10
      mem.seed({ 'n:4': '4' })
      await ended(() => result.current.refresh())
      expect(result.current).toMatchObject({ keys: ['n:4'], error: null })
    })
  })

  it('shows a key that is still there with its value, however often it was removed', async () => {
    const taps = { 'before the list is there': 0, 'once': 1, 'twice': 2 }
    const cases = { 'which was refused': UNKNOWN, 'and another device has written it again': null }
    await each(cases, code => each(taps, async (count) => {
      const { mem, store } = slowStore({ initial: { 'n:1': '1' } })
      mem.setFault('removeItem', code && { code })
      const { result } = await renderHook(() => useCloudCollection<number>(store, 'n:'))
      if (count > 0) await pass()
      const { remove } = result.current
      for (let i = 0; i < Math.max(count, 1); i += 1) await act(() => void remove('n:1').catch(() => undefined))
      await pass()
      if (code == null) {
        expect(shown(result.current)).toEqual({ keys: [], values: {}, loading: false, error: null })
        mem.seed({ 'n:1': '1' })
        await act(() => mem.emitRemoteChange({ keys: ['n:1'] }))
        await pass()
      }
      expect(shown(result.current)).toEqual({ keys: ['n:1'], values: { 'n:1': 1 }, loading: false, error: code })
    }))
  })

  it('says that a listing has failed until one works', async () => {
    const { mem, store } = slowStore({ faults: { getAllKeys: { code: NETWORK_UNAVAILABLE } } })
    const { result } = await renderHook(() => useCloudCollection<number>(store, 'n:'))
    await pass()
    expect(shown(result.current)).toEqual({ keys: [], values: {}, loading: false, error: NETWORK_UNAVAILABLE })
    mem.setFault('getAllKeys', null)
    await ended(() => result.current.refresh())
    expect(result.current.error).toBeNull()
  })

  it('shows nothing of one prefix under another', async () => {
    const { store, takes } = slowStore({ initial: { 'a:1': '1', 'a:2': '1', 'b:1': '2' } })
    const { result, rerender } = await renderHook(
      ({ prefix }: { prefix: string }) => useCloudCollection<number>(store, prefix), { initialProps: { prefix: 'a:' } }
    )
    await pass()
    // Still being removed when the other prefix is on screen.
    takes.removeItem = 50
    await act(() => void result.current.remove('a:1'))
    await rerender({ prefix: 'b:' })
    expect(shown(result.current)).toEqual({ keys: [], values: {}, loading: true, error: null })
    await pass()
    expect(shown(result.current)).toEqual({ keys: ['b:1'], values: { 'b:1': 2 }, loading: false, error: null })
  })
})

it('useAccountStatus tells who is signed in at its provider, and that it is another user', async () => {
  const { mem } = slowStore()
  const fault = { code: NETWORK_UNAVAILABLE, times: 1 }
  const second = slowStore({ accountStatus: 'restricted', faults: { getAccountStatus: fault } })
  // Some providers have no event for it.
  const other: CloudProvider = { ...second.mem, onAccountChange: undefined }
  const provider = tapped<CloudProvider>(mem)
  const { result } = await renderHook(() => useAccountStatus(provider.use()))
  expect(shown(result.current)).toEqual({ status: null, identityChanged: false, error: null })
  // The first answer is from before this.
  await act(() => mem.emitAccountChange({ status: 'noAccount' }))
  await pass()
  expect(shown(result.current)).toEqual({ status: 'noAccount', identityChanged: false, error: null })

  // Stays, for a screen that has yet to look at it.
  await act(() => mem.emitAccountChange({ status: 'available', identityChanged: true }))
  await act(() => mem.emitAccountChange({ status: 'available' }))
  expect(shown(result.current)).toEqual({ status: 'available', identityChanged: true, error: null })

  mem.setFault('getAccountStatus', fault)
  await ended(() => result.current.refresh())
  expect(shown(result.current)).toEqual({ status: 'available', identityChanged: true, error: NETWORK_UNAVAILABLE })
  // An event answers the question as well.
  await act(() => mem.emitAccountChange({ status: 'available' }))
  expect(shown(result.current)).toEqual({ status: 'available', identityChanged: true, error: null })
  for (let i = 0; i < 2; i += 1) await ended(() => result.current.refresh())
  await provider.tap(other)
  expect(shown(result.current)).toEqual({ status: null, identityChanged: false, error: null })
  await pass()
  expect(shown(result.current)).toEqual({ status: null, identityChanged: false, error: NETWORK_UNAVAILABLE })
  await ended(() => result.current.refresh())
  expect(shown(result.current)).toEqual({ status: 'restricted', identityChanged: false, error: null })
})

it('usePendingWrites shows the queue, and looks for what others have added', async () => {
  const { mem, store } = slowStore({ faults: { setItem: { code: NETWORK_UNAVAILABLE } } })
  await ended(() => store.setItem('a', '1'))
  let renders = 0
  const { result, rerender, unmount } = await renderHook((props: { store: CloudStore }) => {
    renders += 1
    return { polled: usePendingWrites(props.store, 50), not: usePendingWrites(props.store, 0) }
  }, { initialProps: { store } })
  const queued = (): string[][] =>
    [result.current.polled, result.current.not].map(r => r.pending.map(e => `${e.key}: ${e.value}`))
  expect(queued()).toEqual([['a: 1'], ['a: 1']])
  renders = 0
  await pass()
  // The queue is the same, so there is nothing to render.
  expect(renders).toBe(0)

  await ended(() => store.setItem('b', '2'))
  await pass()
  await ended(() => store.setItem('b', '3'))
  await pass()
  expect(queued()).toEqual([['a: 1', 'b: 3'], ['a: 1']])

  await act(() => result.current.not.discard(e => e.key === 'a'))
  expect(queued()[1]).toEqual(['b: 3'])
  await rerender({ store: slowStore().store })
  expect(queued()).toEqual([[], []])
  await rerender({ store })
  expect(queued()).toEqual([['b: 3'], ['b: 3']])

  mem.setFault('setItem', null)
  await ended(() => result.current.not.flush())
  expect(queued()).toEqual([[], []])
  expect(mem.dump()).toEqual({ b: '3' })

  const asked = jest.spyOn(store, 'pendingWrites')
  await unmount()
  await pass()
  expect(asked).not.toHaveBeenCalled()
})

it('useRemoteChange calls the listener of the last render, as long as there is one', async () => {
  const { mem, store } = slowStore()
  const heard: unknown[] = []
  const { rerender, unmount } = await renderHook(
    ({ tag }: { tag: string }) => useRemoteChange(store, e => heard.push([tag, e])), { initialProps: { tag: 'first' } }
  )
  await rerender({ tag: 'last' })
  await act(() => mem.emitRemoteChange({ keys: ['k'] }))
  expect(heard).toEqual([['last', { keys: ['k'], reason: 'serverChange', provider: 'memory' }]])
  await unmount()
  await act(() => mem.emitRemoteChange({ keys: ['k'] }))
  expect(heard).toHaveLength(1)
})

it('useQuota asks when it is told to, and forgets the answer with another store', async () => {
  const { store, takes } = slowStore({ quota: { usedBytes: 10, totalBytes: 100 } })
  const { result, rerender } = await renderHook(
    (props: { store: CloudStore }) => useQuota(props.store), { initialProps: { store } }
  )
  await pass()
  expect(shown(result.current)).toEqual({ quota: [], loading: false })
  await act(() => void result.current.refresh())
  expect(result.current.loading).toBe(true)
  await pass()
  const quota = [{ usedBytes: 10, totalBytes: 100, provider: 'memory' }]
  expect(shown(result.current)).toEqual({ quota, loading: false })
  // Asked twice, it is done with the second answer.
  await act(() => void result.current.refresh())
  takes.getQuota = 50
  await act(() => void result.current.refresh())
  await pass(20)
  expect(result.current.loading).toBe(true)
  await pass()
  expect(result.current.loading).toBe(false)
  await rerender({ store: slowStore().store })
  expect(shown(result.current)).toEqual({ quota: [], loading: false })
})
