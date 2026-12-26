import { type CloudSyncError, ErrorCode } from '../errors'
import { createMemoryProvider, type Fault, type MemoryProvider } from '../providers/memory'
import { createCloudStore, type CloudStore } from '../store'
import type { CloudProvider, DroppedWrite } from '../types'
import { disk } from './fakes'

export const offline = { code: ErrorCode.NETWORK_UNAVAILABLE }
export const full = { code: ErrorCode.QUOTA_EXCEEDED }
export const expired = { code: ErrorCode.AUTH_EXPIRED }

/**
 * A store over memory doubles with the given names. Every `open()` is another
 * start of the app, with the same providers and the same disk, or another store
 * that uses only some of the providers.
 */
export function device(names = ['a', 'b'], options: Partial<Parameters<typeof createCloudStore>[0]> = {}) {
  const providers = names.map(name => createMemoryProvider({ name }))
  const dropped: DroppedWrite[] = []
  const errors: CloudSyncError[] = []
  const outboxStorage = disk()
  const open = (some = names): CloudStore => {
    const store = createCloudStore({
      providers: some,
      outboxStorage,
      // Nothing is remembered, so that a provider that goes away is noticed at once.
      availabilityTtlMs: 0,
      onDropped: d => dropped.push(d),
      onError: e => errors.push(e),
      ...options,
    })
    for (const p of providers) store.registerProvider(p)
    return store
  }
  return {
    providers, dropped, errors, outboxStorage, open, store: open(),
    /** What each provider has. */
    stored: () => providers.map(p => p.dump()),
    /** What is written on the disk as the queue. */
    written: () => outboxStorage.getString('rncs.outbox.v1') ?? '[]',
  }
}

/** Does something while these providers take neither values nor removals, for want of a network if not told why. */
export async function whileFailing(
  providers: MemoryProvider[],
  fn: () => Promise<unknown>,
  fault: Fault = offline
): Promise<void> {
  const set = (to: Fault | null): void => {
    for (const p of providers) for (const op of ['setItem', 'removeItem'] as const) p.setFault(op, to)
  }
  set(fault)
  await fn()
  set(null)
}

/** Runs it as if that much time had passed. */
export async function later<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  const now = Date.now()
  const clock = jest.spyOn(Date, 'now').mockImplementation(() => now + ms)
  try {
    return await fn()
  }
  finally {
    clock.mockRestore()
  }
}

type Method = 'getItem' | 'getItemWithMeta' | 'multiGet' | 'multiGetWithMeta' | 'getAllKeys'
  | 'setItem' | 'removeItem' | 'multiSet' | 'multiRemove' | 'isAvailable'

/** Has something happen at every call of a method, before the provider does its work and after. */
export function around(
  p: CloudProvider,
  method: Method,
  { before, after }: { before?: () => unknown; after?: () => unknown }
): void {
  const original = p[method] as (...args: unknown[]) => Promise<unknown>
  Object.assign(p, { [method]: async (...args: unknown[]) => {
    await before?.()
    const answer = await original(...args)
    await after?.()
    return answer
  } })
}

/** Holds the calls of a method until it is released. `started` tells of the first one. */
export function hold(p: CloudProvider, method: Method): { started: Promise<void>; release: () => void } {
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let start!: () => void
  const started = new Promise<void>((resolve) => {
    start = resolve
  })
  around(p, method, { before: () => {
    start()
    return held
  } })
  return { started, release }
}

/** What becomes of a call: `done`, or the code of its error. */
export const codeOf = (call: Promise<unknown>): Promise<string> =>
  call.then(() => 'done', (e: CloudSyncError) => e.code)

/** A key by every way there is to read it. */
export const readings = async (store: CloudStore, key = 'k'): Promise<(string | null)[]> => [
  await store.getItem(key),
  (await store.multiGet([key]))[0][1],
  (await store.getAllItems())[key] ?? null,
]
