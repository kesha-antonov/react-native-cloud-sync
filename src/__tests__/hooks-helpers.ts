import { useSyncExternalStore } from 'react'
import { act } from '@testing-library/react-native'

import { CloudSyncError, type ErrorCode } from '../errors'
import {
  useCloudCollection, useCloudItem, type UseCloudItemResult, useCloudItems, type UseCloudItemsOptions,
  type UseCloudItemsResult,
} from '../hooks'
import { createMemoryProvider, type MemoryProvider, type MemoryProviderOptions } from '../providers/memory'
import { createCloudStore, type CloudStore } from '../store'
import { wait } from './fakes'

/**
 * A store on a provider that needs 10 ms for a call, or as many as the test puts into `takes`. A read
 * is answered with what was there when it was made, and a write is done when its time is over.
 */
export function slowStore(options: MemoryProviderOptions = {}) {
  const mem = createMemoryProvider(options)
  const takes = {
    getItem: 10, multiGet: 10, getAllKeys: 10, setItem: 10, removeItem: 10, getQuota: 10, getAccountStatus: 10,
  }
  const calls = mem as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
  for (const name of Object.keys(takes) as (keyof typeof takes)[]) {
    const call = calls[name]
    calls[name] = name === 'setItem' || name === 'removeItem'
      ? (...args) => wait(takes[name]).then(() => call(...args))
      : (...args) => call(...args).finally(() => wait(takes[name]))
  }
  const store = createCloudStore({ providers: [mem.name] })
  store.registerProvider(mem)
  return { mem, store, takes }
}

/** Lets time go by, with a render every 10 ms. */
export async function pass(ms = 100): Promise<void> {
  for (let gone = 0; gone < ms; gone += 10) await act(() => jest.advanceTimersByTimeAsync(10))
}

/** Makes a call and lets it end. Returns the code of its failure. */
export async function ended(call: () => Promise<unknown>): Promise<ErrorCode | undefined> {
  let code: ErrorCode | undefined
  await act(() => void call().catch((e: CloudSyncError) => {
    code = e.code
  }))
  await pass()
  return code
}

/**
 * Something that a tap changes. React renders that ahead of what is waiting, and
 * what is waiting then must not bring back what was there before.
 */
export function tapped<T>(first: T) {
  let now = first
  const listeners = new Set<() => void>()
  const follow = (listener: () => void) => {
    listeners.add(listener)
    return () => void listeners.delete(listener)
  }
  return {
    use: (): T => useSyncExternalStore(follow, () => now),
    tap: (next: T) => act(() => {
      now = next
      for (const listener of listeners) listener()
    }),
  }
}

/** Something changes elsewhere, and what is read again is the same. React keeps such changes of state waiting. */
export async function nothingNew(mem: MemoryProvider): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    await act(() => mem.emitRemoteChange({ keys: [] }))
    await pass()
  }
}

/** What a hook shows: all it returns but the functions, and an error as its code. */
export function shown(result: object): Record<string, unknown> {
  const data = Object.entries(result).filter(([, value]) => typeof value !== 'function')
  return Object.fromEntries(data.map(([name, value]) => [name, value instanceof CloudSyncError ? value.code : value]))
}

type UseOne = (store: CloudStore, options?: UseCloudItemsOptions<string>) => UseCloudItemResult<string>

function asOne(items: UseCloudItemsResult<string>, value: string | null): UseCloudItemResult<string> {
  const { loading, error, setValue, remove, refresh } = items
  return { value, loading, error, setValue: next => setValue('n:1', next), remove: () => remove('n:1'), refresh }
}
const useItem: UseOne = (store, options) => useCloudItem<string>(store, 'n:1', options)
const useItems: UseOne = (store, options) => {
  const items = useCloudItems<string>(store, ['n:1'], options)
  return asOne(items, items.values['n:1'] ?? null)
}
const useCollection: UseOne = (store, options) => {
  const notes = useCloudCollection<string>(store, 'n:', options)
  // A key that is listed is a row on the screen, with a value or without.
  return asOne(notes, notes.keys.length > 0 ? notes.keys.map(key => notes.values[key] ?? '?').join() : null)
}

/** The three hooks for values, each as one that shows the key `n:1`. What holds for one holds for all. */
export const HOOKS = { useCloudItem: useItem, useCloudItems: useItems, useCloudCollection: useCollection }
