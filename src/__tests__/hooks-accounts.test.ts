import { useEffect } from 'react'
import { act, renderHook } from '@testing-library/react-native'

import { ErrorCode } from '../errors'
import { usePendingWrites, useQuota } from '../hooks'
import { createCloudKitProvider } from '../providers/cloudKit'
import { createGoogleDriveProvider } from '../providers/googleDrive'
import type { MemoryProvider } from '../providers/memory'
import { createCloudStore, type CloudStore } from '../store'
import { each, fakeCloudKits, fakeDrives } from './fakes'
import { ended, HOOKS, nothingNew, pass, shown, slowStore, tapped } from './hooks-helpers'

const { CANCELLED, NETWORK_UNAVAILABLE, NOT_SIGNED_IN } = ErrorCode
const ALICE = { initial: { 'n:1': '"alice"' } }
const OWNERS = { a1: 'alice', a2: 'alice', b1: 'bob' }

jest.useFakeTimers()

/** Bob signs in, with data of his own. */
function signInBob(mem: MemoryProvider): void {
  mem.seed({ 'n:1': '"bob"' })
  mem.emitAccountChange({ status: 'available', identityChanged: true })
}

describe('another user', () => {
  it('sees what is theirs, and nothing of the one before', async () => {
    const cases = {
      'watching': { watch: true, fault: null, isReading: false },
      'not watching': { watch: false, fault: null, isReading: false },
      'while something is read for the one before': { watch: true, fault: null, isReading: true },
      'whose data cannot be read': { watch: true, fault: { code: NETWORK_UNAVAILABLE }, isReading: false },
    }
    await each(HOOKS, useOne => each(cases, async ({ watch, fault, isReading }) => {
      const { mem, store, takes } = slowStore(ALICE)
      const screen: unknown[] = []
      const { result } = await renderHook(() => {
        const one = useOne(store, { watch })
        // A render that starts over is thrown away by React, and never gets here.
        useEffect(() => void screen.push(shown(one)))
        return one
      })
      await pass()
      mem.setFault('getItem', { code: ErrorCode.QUOTA_EXCEEDED })
      await ended(() => result.current.refresh())
      expect(shown(result.current)).toEqual({ value: 'alice', loading: false, error: ErrorCode.QUOTA_EXCEEDED })
      await nothingNew(mem)
      mem.setFault('getItem', null)
      await nothingNew(mem)
      if (isReading) {
        Object.assign(takes, { getItem: 50, multiGet: 50, getAllKeys: 50 })
        await act(() => void result.current.refresh())
        Object.assign(takes, { getItem: 10, multiGet: 10, getAllKeys: 10 })
      }
      screen.length = 0
      mem.setFault('getItem', fault)
      mem.setFault('getAllKeys', fault)
      await act(() => signInBob(mem))
      await pass()
      expect(screen[0]).toEqual({ value: null, loading: true, error: null })
      expect(screen.at(-1)).toEqual({ value: fault == null ? 'bob' : null, loading: false, error: fault?.code ?? null })
      expect(JSON.stringify(screen)).not.toContain('alice')
    }))
  })

  it('does not wait for a write of the one before, and is not told how it ended', async () => {
    await each(HOOKS, useOne => each({ 'a save': 'setItem', 'a removal': 'removeItem' } as const, async (op) => {
      const { mem, store, takes } = slowStore(ALICE)
      const { result } = await renderHook(() => useOne(store))
      await pass()
      takes[op] = 60
      mem.setFault(op, { code: ErrorCode.QUOTA_EXCEEDED })
      const { setValue, remove } = result.current
      await act(() => void (op === 'setItem' ? setValue('alice 2') : remove()).catch(() => undefined))
      await act(() => signInBob(mem))
      await pass(30)
      expect(shown(result.current)).toEqual({ value: 'bob', loading: false, error: null })
      await pass()
      expect(shown(result.current)).toEqual({ value: 'bob', loading: false, error: null })
    }))
  })

  it('does not get the writes that were meant for the one before, from a timer for example', async () => {
    const screens = { 'still open': 'bob', 'closed': null, 'moved to another store': 'other' }
    await each(HOOKS, useOne => each(screens, async (value, screen) => {
      const { mem, store } = slowStore(ALICE)
      const other = slowStore({ initial: { 'n:1': '"other"' } })
      const { result, rerender, unmount } = await renderHook(
        (props: { store: CloudStore }) => useOne(props.store), { initialProps: { store } }
      )
      await pass()
      const { setValue, remove, refresh } = result.current
      const late: Promise<unknown>[] = []
      const callLate = (): void => {
        for (const call of [setValue('alice 2'), remove(), refresh()])
          late.push(call.catch((e: { code: string }) => e.code))
      }
      // Right with the event as well, before anything has been rendered.
      store.onAccountChange(callLate)
      if (screen === 'closed') await unmount()
      if (screen === 'moved to another store') await rerender({ store: other.store })
      await act(() => signInBob(mem))
      await pass()
      await act(callLate)
      await pass()
      const ofOne = [CANCELLED, CANCELLED, undefined]
      expect(await Promise.all(late)).toEqual([...ofOne, ...ofOne])
      expect([mem.dump(), other.mem.dump()]).toEqual([{ 'n:1': '"bob"' }, { 'n:1': '"other"' }])
      if (value == null) return
      expect(shown(result.current)).toEqual({ value, loading: false, error: null })

      // The functions of the present render are the present user's.
      await rerender({ store })
      await pass()
      expect(await ended(() => result.current.setValue('bob 2'))).toBeUndefined()
      expect(mem.dump()).toEqual({ 'n:1': '"bob 2"' })
    }))
  })

  it('does not see pending writes or a quota of the one before', async () => {
    const { mem, store, takes } = slowStore({
      quota: { usedBytes: 7 }, faults: { setItem: { code: NETWORK_UNAVAILABLE } },
    })
    await ended(() => store.setItem('k', 'secret of alice'))
    const { result } = await renderHook(() => ({ writes: usePendingWrites(store, 0), space: useQuota(store) }))
    await ended(() => result.current.space.refresh())
    const { discard } = result.current.writes
    expect(result.current).toMatchObject({ writes: { pending: [{ key: 'k' }] }, space: { quota: [{ usedBytes: 7 }] } })

    // Asked for once more, and answered when the other one is there.
    takes.getQuota = 50
    await act(() => void result.current.space.refresh())
    await act(() => signInBob(mem))
    expect(result.current).toMatchObject({ writes: { pending: [] }, space: { quota: [] } })
    await pass()
    expect(shown(result.current.space)).toEqual({ quota: [], loading: false })

    await ended(() => store.setItem('k', 'of bob'))
    await act(() => discard())
    expect(store.pendingWrites()).toMatchObject([{ key: 'k', value: 'of bob' }])
  })
})

/** Providers that report no sign-in: the app just has another token from then on. */
const SILENT = {
  'Google Drive': (getAccessToken: () => string) => {
    const { fetchImpl, ...server } = fakeDrives(OWNERS)
    return { ...server, provider: createGoogleDriveProvider({ getAccessToken, fetchImpl }) }
  },
  'CloudKit over REST': (getAuthToken: () => string) => {
    const { fetchImpl, ...server } = fakeCloudKits(OWNERS)
    return {
      ...server,
      provider: createCloudKitProvider({
        containerIdentifier: 'iCloud.test', apiToken: 'api', environment: 'development', getAuthToken, fetchImpl,
      }),
    }
  },
}

type Connect = (typeof SILENT)[keyof typeof SILENT]
type UseOne = (typeof HOOKS)[keyof typeof HOOKS]

it('somebody who signs in where nobody reports it is noticed, at whatever moment that is', async () => {
  /** What Alice sees after it. */
  const works = { 'a load': 'alice', 'a save': 'alice 2', 'a removal': null }
  type Work = keyof typeof works
  /** The next token is there from the given request on, or before all of them. Returns how many there were. */
  const play = async (connect: Connect, useOne: UseOne, work: Work, next: string, at: number): Promise<number> => {
    let token = 'a1'
    const { provider, state, seed, calls, valuesOf } = connect(() => token)
    for (const user of ['alice', 'bob']) seed(user, 'n:1', JSON.stringify(user))
    const store = createCloudStore({ providers: [provider.name], validateKeys: false })
    store.registerProvider(provider)
    let count = 0
    const begin = (): void => {
      state.before = () => {
        count += 1
        if (count === at) token = next
      }
    }
    if (work === 'a load') begin()
    const { result, unmount } = await renderHook(() => useOne(store, { watch: false }))
    await pass(50)
    if (work !== 'a load') {
      // What is known of a file is out of date by then.
      await act(() => jest.advanceTimersByTimeAsync(600_000))
      begin()
      if (at === 0) token = next
      const { setValue, remove } = result.current
      await act(() => void (work === 'a save' ? setValue('alice 2') : remove()).catch(() => undefined))
      await pass(50)
    }
    // Where nothing was asked for with the next token, nobody can know of it.
    const value = calls.some(call => call.token === 'b1') ? 'bob' : works[work]
    expect([work, next, at, shown(result.current)]).toEqual([work, next, at, { value, loading: false, error: null }])
    // What Alice's screen has written is not for Bob.
    expect(valuesOf('bob')).toEqual({ 'n:1': '"bob"' })
    await unmount()
    return count
  }
  const { useCloudItem, useCloudCollection } = HOOKS
  await each(SILENT, connect => each({ useCloudItem, useCloudCollection }, async (useOne) => {
    for (const work of Object.keys(works) as Work[])
      for (const next of ['a2', 'b1'])
        for (let at = work === 'a load' ? 1 : 0, count = 1; at <= count; at += 1)
          count = await play(connect, useOne, work, next, at)
  }))
})

it('the same user keeps what is on screen when signed out, and it is read again on return', async () => {
  await each(HOOKS, useOne => each({ 'watching': true, 'not watching': false }, async (watch) => {
    const { mem, store } = slowStore(ALICE)
    const { result } = await renderHook(() => useOne(store, { watch }))
    await pass()
    mem.setAvailable(false)
    await act(() => mem.emitAccountChange({ status: 'noAccount' }))
    await pass()
    expect(shown(result.current)).toEqual({ value: 'alice', loading: false, error: null })
    await ended(() => result.current.refresh())
    expect(shown(result.current)).toEqual({ value: 'alice', loading: false, error: NOT_SIGNED_IN })

    mem.setAvailable(true)
    mem.seed({ 'n:1': '"alice 2"' })
    await act(() => mem.emitAccountChange({ status: 'available' }))
    await pass()
    expect(shown(result.current)).toEqual(watch
      ? { value: 'alice 2', loading: false, error: null }
      : { value: 'alice', loading: false, error: NOT_SIGNED_IN })
  }))
})

it('what is being written is there when its store comes back on screen', async () => {
  await each(HOOKS, async (useOne) => {
    const [alice, bob] = [slowStore(ALICE), slowStore()]
    const { result, rerender } = await renderHook(
      ({ store }: { store: CloudStore }) => useOne(store), { initialProps: { store: alice.store } }
    )
    await pass()
    alice.takes.setItem = 50
    await act(() => void result.current.setValue('alice 2'))
    for (const { store } of [bob, alice]) await rerender({ store })
    await pass()
    expect(shown(result.current)).toEqual({ value: 'alice 2', loading: false, error: null })
  })
})

it('nothing of one store is shown for another, also when that cannot be read', async () => {
  const cases = { 'one that can be read': undefined, 'one that cannot': { code: NETWORK_UNAVAILABLE } }
  await each(HOOKS, useOne => each(cases, async (fault) => {
    const alice = slowStore(ALICE)
    const bob = slowStore({ initial: { 'n:1': '"bob"' }, faults: { getItem: fault, getAllKeys: fault } })
    const store = tapped(alice.store)
    const { result } = await renderHook(() => useOne(store.use()))
    await pass()
    const ofBob = fault == null
      ? { value: 'bob', loading: false, error: null }
      : { value: null, loading: false, error: NETWORK_UNAVAILABLE }
    await nothingNew(alice.mem)
    await store.tap(bob.store)
    await pass()
    expect(shown(result.current)).toEqual(ofBob)
    await store.tap(alice.store)
    await pass()

    // Still on its way, and nothing that the other store has to do with.
    alice.takes.removeItem = 50
    await act(() => void result.current.remove())
    await store.tap(bob.store)
    expect(shown(result.current)).toEqual({ value: null, loading: true, error: null })
    await pass()
    expect(shown(result.current)).toEqual(ofBob)
  }))
})
