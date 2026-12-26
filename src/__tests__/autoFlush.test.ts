import { createMemoryProvider } from '../providers/memory'
import { createCloudStore } from '../store'
import type { CloudStoreOptions } from '../types'

const app = (globalThis as unknown as {
  __RNCloudSync: { setAppState: (s: string) => void; reset: () => void }
}).__RNCloudSync

beforeEach(() => {
  app.reset()
  jest.useFakeTimers()
})

afterEach(() => {
  jest.useRealTimers()
})

function open(autoFlush: CloudStoreOptions['autoFlush']) {
  const store = createCloudStore({ providers: ['memory'], autoFlush })
  store.registerProvider(createMemoryProvider())
  const flush = jest.spyOn(store, 'flushOutbox')
  /** How often the queue is sent while something happens. */
  const flushes = (during: () => void): number => {
    flush.mockClear()
    during()
    return flush.mock.calls.length
  }
  return { store, flushes }
}

const leave = (): void => {
  for (const state of ['inactive', 'background']) app.setAppState(state)
}
const comeBack = (): void => {
  for (const state of ['inactive', 'active', 'active']) app.setAppState(state)
}

describe('autoFlush', () => {
  it('sends the queue soon after the start, when the app comes back, and every minute it is in front', () => {
    const { store, flushes } = open(true)
    expect(flushes(() => jest.advanceTimersByTime(5_000))).toBe(1)
    expect(flushes(() => jest.advanceTimersByTime(120_000))).toBe(2)
    leave()
    expect(flushes(() => jest.advanceTimersByTime(600_000))).toBe(0)
    expect(flushes(comeBack)).toBe(1)

    store.dispose()
    leave()
    expect(flushes(() => {
      comeBack()
      jest.advanceTimersByTime(600_000)
    })).toBe(0)
  })

  it('leaves out what is switched off, and everything once the store is disposed', () => {
    const withoutInterval = open({ intervalMs: 0 })
    const inFrontOnly = open({ onForeground: false, intervalMs: 1_000 })
    const disposed = open(true)
    disposed.store.dispose()
    expect(disposed.flushes(() => jest.advanceTimersByTime(5_000))).toBe(0)
    expect(withoutInterval.flushes(() => jest.advanceTimersByTime(600_000))).toBe(0)
    expect(inFrontOnly.flushes(() => jest.advanceTimersByTime(3_000))).toBe(3)
    leave()
    expect(inFrontOnly.flushes(comeBack)).toBe(0)
    for (const { store } of [withoutInterval, inFrontOnly]) store.dispose()
  })
})
