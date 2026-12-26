import { ErrorCode } from '../errors'
import type { MemoryProvider } from '../providers/memory'
import { codeOf, device, whileFailing } from './device'
import { onOwnClock, wait } from './fakes'

/**
 * `dispose()` ends the store's subscriptions, not the calls that are running,
 * and an app may go on using the store: React's StrictMode runs every effect's
 * clean-up once and then uses the same store again.
 */

onOwnClock()

const switched = { status: 'available', identityChanged: true } as const
const slowly = { encode: (v: string) => wait(10).then(() => v), decode: (v: string) => v }

/** How many listen to the account changes of the provider. */
function counted(p: MemoryProvider): () => number {
  let listening = 0
  const subscribe = p.onAccountChange!.bind(p)
  p.onAccountChange = (listener) => {
    listening += 1
    const off = subscribe(listener)
    return () => {
      listening -= 1
      off()
    }
  }
  return () => listening
}

describe('what is running when the store is disposed', () => {
  it('goes through, unless another user signs in meanwhile', async () => {
    for (const isSwitched of [true, false]) {
      const { providers: [a], store } = device(['a'], { codec: slowly })
      const listening = counted(a)
      const calls = [store.setItem('k', 'v'), store.getItem('other'), store.getAllKeys(), store.flushOutbox()]
      const outcomes = Promise.all(calls.map(codeOf))
      store.dispose()
      expect(listening()).toBe(1)
      await wait(2)
      if (isSwitched) a.emitAccountChange(switched)
      expect((await outcomes)[0]).toBe(isSwitched ? ErrorCode.CANCELLED : 'done')
      expect(a.dump()).toEqual(isSwitched ? {} : { k: 'v' })
      expect(listening()).toBe(0)
    }
  })

  it('may be a repair after a read', async () => {
    const { providers: [a, b], store } = device(['a', 'b'], { codec: slowly, resolve: c => c[0].value })
    a.seed({ k: 'of alice' })
    const listening = counted(b)
    expect(await store.getItem('k')).toBe('of alice')
    store.dispose()
    expect(listening()).toBe(1)
    b.emitAccountChange(switched)
    await wait(20)
    expect([b.dump(), listening()]).toEqual([{}, 0])
  })
})

describe('a store that is used again after dispose()', () => {
  it('works, and listens only as long as a call runs or somebody listens to it', async () => {
    const { providers: [a], store } = device(['a'])
    const listening = counted(a)
    await store.setItem('k', '1')
    expect(listening()).toBe(1)
    store.dispose()
    expect(listening()).toBe(0)

    const write = store.setItem('k', '2')
    expect(listening()).toBe(1)
    await write
    expect(await store.getItem('k')).toBe('2')
    expect(listening()).toBe(0)

    const seen: unknown[] = []
    const off = store.onAccountChange(e => seen.push(e))
    await store.getItem('k')
    a.emitAccountChange(switched)
    expect(seen).toHaveLength(1)
    off()
    expect(listening()).toBe(0)
  })

  it('does not take the next user for the one it knew, however late the provider names either', async () => {
    // How long it takes to name the user before, and what comes between the save and the flush.
    for (const [before, pause] of [[0, 0], [0, 5], [0, 15], [10, 0], [10, 5], [10, 15]]) {
      const { providers: [a], store, dropped } = device(['a'])
      a.getAccountId = () => wait(before).then(() => 'alice')
      await store.setItem('k', 'of alice')
      store.dispose()

      a.getAccountId = () => wait(8).then(() => 'bob')
      a.seed({ gone: 'of bob' })
      a.emitAccountChange(switched)
      await wait(before * 2)
      // Offline, and the save fails before the provider has said who is there.
      await whileFailing([a], () => store.setItem('k', 'of bob'))
      if (pause > 0) await wait(pause)
      expect(await store.flushOutbox()).toMatchObject({ drained: 1, remaining: 0 })
      expect([dropped, a.dump()]).toEqual([[], { gone: 'of bob', k: 'of bob' }])
    }
  })

  it('does not hide a key of the next user behind a removal by the one before', async () => {
    const { providers: [a], store, dropped } = device(['a'])
    a.setAccountId('alice')
    await store.setItem('k', 'of alice')
    await whileFailing([a], () => store.removeItem('k'))
    store.dispose()

    a.setAccountId('bob')
    a.seed({ k: 'of bob' })
    a.emitAccountChange(switched)
    expect(await store.getItem('k')).toBe('of bob')
    await store.flushOutbox()
    expect(dropped).toMatchObject([{ reason: 'accountChanged', entry: { key: 'k' } }])
    expect(a.dump()).toEqual({ k: 'of bob' })
  })
})
