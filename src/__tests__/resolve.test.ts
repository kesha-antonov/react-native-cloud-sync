import type { MemoryProvider } from '../providers/memory'
import {
  resolveByModifiedAt, resolveByPreferenceOrder, resolveByTimestamp, resolveByUnion, resolveFirstOf,
} from '../resolvers'
import type { CloudStore } from '../store'
import type { CloudStoreOptions, ResolveFn } from '../types'
import { around, device, full, hold, later, offline, readings, whileFailing } from './device'
import { each, onOwnClock, wait } from './fakes'

/** Two copies of a key that differ: which one a read gives, and what becomes of the other. */

onOwnClock()

const stamped = (updatedAt: unknown, text = ''): string => JSON.stringify({ text, updatedAt })
/** A repair runs after the read has its answer. */
const repaired = (): Promise<void> => wait(5)

describe('the resolvers of the package', () => {
  /** The copies in order of preference, some with the date the server has for them. */
  const choose = (resolve: ResolveFn, ...copies: (string | [value: string, modifiedAt: number])[]) =>
    resolve(copies.map((copy, i) => {
      const [value, modifiedAt] = typeof copy === 'string' ? [copy] : copy
      return { provider: `p${i}`, value, modifiedAt }
    }))

  it('take the copy stored last, or the first one when that cannot be told', () => {
    const byServer = resolveByModifiedAt()
    expect(choose(byServer, ['old', 1], ['new', 2])).toBe('new')
    expect(choose(byServer, 'undated', ['dated', 1], ['older', 0])).toBe('dated')
    // The same again and again, not one copy now and the other one next time.
    expect(choose(byServer, ['first', 5], ['second', 5])).toBe('first')
    expect(choose(byServer, 'first', 'second')).toBe('first')

    const byApp = resolveByTimestamp()
    expect(choose(byApp, stamped(1), stamped(9), stamped(2))).toBe(stamped(9))
    expect(choose(byApp, stamped(1), stamped('2026-01-02T00:00:00.000Z'))).toContain('2026')
    expect(choose(byApp, 'no JSON', 'null', stamped('soon'), stamped(null), stamped(1))).toBe(stamped(1))
    expect(choose(byApp, stamped(5, 'first'), stamped(5, 'second'))).toBe(stamped(5, 'first'))
    expect(choose(byApp, 'first', 'second')).toBe('first')
    expect(choose(resolveByTimestamp('at'), stamped(9), '{"at":1}')).toBe('{"at":1}')
  })

  it('merge lists, each element once', () => {
    const list = (...items: unknown[]): string => JSON.stringify(items)
    const union = resolveByUnion()
    expect(choose(union, list(3, 1), list(2, 1, '1'), list())).toBe(list(3, 1, 2, '1'))
    expect(choose(union, 'no list', list('b'))).toBe(list('b'))
    expect(choose(union, 'no list', '{"b":1}')).toBe('no list')

    const byId = resolveByUnion<{ id: number | string }>({ key: item => item.id })
    // An element without an id is one of its own, unless the very same is there already.
    expect(choose(byId,
      list({ id: 1, from: 'a' }, { id: '2', from: 'a' }, { name: 'x' }, null),
      list({ id: 1, from: 'b' }, { id: '2', from: 'b' }, { id: 2 }, { name: 'y' }, { name: 'x' }, null)
    )).toBe(list({ id: 1, from: 'a' }, { id: '2', from: 'a' }, { name: 'x' }, null, { id: 2 }, { name: 'y' }))
  })

  it('can be combined', () => {
    const [older, newer] = [stamped(1), stamped(9)]
    const documented = resolveByModifiedAt({ fallback: resolveByTimestamp() })
    expect(choose(documented, older, newer)).toBe(newer)
    expect(choose(documented, [newer, 1], [older, 2])).toBe(older)
    expect(choose(resolveFirstOf(() => null, resolveByTimestamp()), older, newer)).toBe(newer)
    // It always has an answer, so that what comes after it is never asked.
    expect(choose(resolveFirstOf(resolveByModifiedAt(), resolveByTimestamp()), older, newer)).toBe(older)
    expect(choose(resolveFirstOf(() => null), 'a')).toBeNull()
    for (const resolve of [documented, resolveByTimestamp(), resolveByUnion(), resolveByPreferenceOrder])
      expect(resolve([])).toBeNull()
  })
})

/** `k` is at both providers, and the copy that the first one has is a second older. */
async function twoCopies(options: Partial<CloudStoreOptions> = {}) {
  const all = device(['a', 'b'], { resolve: resolveByModifiedAt(), ...options })
  const [a, b] = all.providers
  await later(-1000, () => a.setItem('k', 'old'))
  await b.setItem('k', 'new')
  return { ...all, a, b }
}

describe('a read', () => {
  it('gives the copy the resolver takes, in every way there is to read', async () => {
    const { store } = await twoCopies({ repairOnRead: false })
    expect(await readings(store)).toEqual(['new', 'new', 'new'])
    // Without one it is the copy of the first provider, however old.
    for (const resolve of [undefined, resolveByPreferenceOrder])
      expect(await readings((await twoCopies({ resolve })).store)).toEqual(['old', 'old', 'old'])
  })

  it('asks every provider at the same time, and once for all keys', async () => {
    const { a, b, store } = await twoCopies({ repairOnRead: false })
    const requests = async (from: CloudStore, p: MemoryProvider): Promise<number> => {
      const before = p.calls.getItem
      await from.multiGet(['k', 'x', 'y'])
      return p.calls.getItem - before
    }
    expect([await requests(store, a), await requests(store, b)]).toEqual([1, 1])
    // There is no batch that gives the dates ...
    delete a.multiGetWithMeta
    expect(await store.multiGet(['k'])).toEqual([['k', 'new']])
    expect(await requests(store, a)).toBe(3)
    // ... which not every resolver needs.
    const { providers: [c], store: other } = device(['c'], { resolve: resolveByTimestamp() })
    delete c.multiGetWithMeta
    expect(await requests(other, c)).toBe(1)

    const held = [a, b].map(p => hold(p, 'getItemWithMeta'))
    const read = store.getItem('k')
    await Promise.all(held.map(h => h.started))
    for (const h of held) h.release()
    expect(await read).toBe('new')
  })
})

describe('read repair', () => {
  it('gives the others the copy that was taken, unless it is not to', async () => {
    await each<(store: CloudStore) => Promise<unknown>>({
      getItem: store => store.getItem('k'),
      multiGet: store => store.multiGet(['k', 'x']),
      getAllItems: store => store.getAllItems(),
    }, async (read) => {
      const { store, stored } = await twoCopies()
      await read(store)
      await repaired()
      expect(stored()).toEqual([{ k: 'new' }, { k: 'new' }])
      const { store: other, stored: left } = await twoCopies({ repairOnRead: false })
      await read(other)
      await repaired()
      expect(left()).toEqual([{ k: 'old' }, { k: 'new' }])
    })
  })

  it('of many keys goes a few at a time where each is a request, and keeps no save waiting', async () => {
    const KEYS = Array.from({ length: 20 }, (_, i) => `k${i}`)
    for (const requestPerKey of [true, false]) {
      const { providers: [a, b], store } = device(['a', 'b'], { resolve: resolveByTimestamp('updatedAt') })
      a.seed(Object.fromEntries(KEYS.map(k => [k, stamped(1)])))
      let atOnce = 0
      store.registerProvider({ ...b, requestPerKey, setItem: async (key, value) => {
        atOnce += 1
        await wait(100)
        await b.setItem(key, value)
      } })
      await store.getAllItems()
      await wait(50)
      expect(atOnce).toBe(requestPerKey ? 3 : 20)
      if (!requestPerKey) continue
      const since = Date.now()
      await store.setItem('k19', stamped(2))
      expect(Date.now() - since).toBeLessThan(50)
      await wait(1000)
      // That one was not copied any more: it would have been the older value.
      expect(Object.keys(b.dump())).toEqual(KEYS.slice(0, 19))
    }
  })

  it('gives a provider that was signed out what it has missed', async () => {
    for (const writeMode of ['failover', 'mirror'] as const)
      for (const resolve of [resolveByTimestamp('updatedAt'), resolveByModifiedAt()]) {
        const { store, stored, providers: [a] } = device(['a', 'b'], { writeMode, resolve })
        await store.setItem('k', stamped(1))
        await wait(2)
        a.setAvailable(false)
        await store.setItem('k', stamped(2))
        a.setAvailable(true)
        expect(await store.getItem('k')).toBe(stamped(2))
        await repaired()
        expect(stored()).toEqual([{ k: stamped(2) }, { k: stamped(2) }])
      }
  })

  it('leaves a provider alone that did not answer, or cannot have the key', async () => {
    const { b, store, stored } = await twoCopies()
    b.setFault('getItem', offline)
    expect(await readings(store)).toEqual(['old', 'old', 'old'])
    await repaired()
    expect(stored()).toEqual([{ k: 'old' }, { k: 'new' }])

    const { providers: [cloudKit, drive], store: strict } = device(['cloudKit', 'googleDrive'], {
      resolve: resolveByModifiedAt(),
    })
    drive.seed({ 'a/b': '1' })
    expect(await strict.getAllItems()).toEqual({ 'a/b': '1' })
    await repaired()
    expect(cloudKit.calls.setItem).toBe(0)
  })

  it('copies nothing by dates while a provider that has them does not answer', async () => {
    const three = async (options: Partial<CloudStoreOptions>) => {
      const all = device(['a', 'b', 'c'], { writeMode: 'mirror', ...options })
      const [a, b, c] = all.providers
      await whileFailing([a], () => all.store.setItem('k', stamped(1)))
      await wait(2)
      await b.setItem('k', stamped(2))
      await wait(2)
      await c.setItem('k', stamped(3))
      c.setFault('getItem', offline)
      return { ...all, c }
    }
    const { c, store, stored } = await three({ resolve: resolveByModifiedAt() })
    // With a date of today it would come before the newer one, which nobody can see now.
    expect(await readings(store)).toEqual(Array(3).fill(stamped(2)))
    await repaired()
    expect(stored()).toEqual([{}, { k: stamped(2) }, { k: stamped(3) }])
    // One that is out of date for certain is not sent any more.
    expect(store.pendingWrites()).toEqual([])
    c.setFault('getItem', null)
    expect(await store.getItem('k')).toBe(stamped(3))
    await repaired()
    expect(stored()).toEqual(Array(3).fill({ k: stamped(3) }))

    // The app's own dates go with the value, and one without any never comes first.
    const byApp = await three({ resolve: resolveByTimestamp() })
    const undated = await three({ resolve: resolveByModifiedAt() })
    delete undated.c.getItemWithMeta
    delete undated.c.multiGetWithMeta
    for (const { store: other, stored: copies } of [byApp, undated]) {
      expect(await other.getItem('k')).toBe(stamped(2))
      await repaired()
      expect(copies()).toEqual([{ k: stamped(2) }, { k: stamped(2) }, { k: stamped(3) }])
    }
  })

  it('removes the older copy where the other one has no room', async () => {
    const long = 'x'.repeat(50)
    const { providers: [kv, b], store, stored } = device(['icloudKV', 'b'], {
      tiering: { kvMaxBytes: 10, recordMaxBytes: 1000 }, resolve: () => long, writeMode: 'mirror',
    })
    kv.seed({ k: 'old' })
    b.seed({ k: long })
    // One that is still to be sent there goes as well.
    await whileFailing([kv, b], () => store.setItem('k', 'queued'))
    expect(await store.getItem('k')).toBe(long)
    await repaired()
    expect([...stored(), store.pendingWrites()]).toEqual([{}, { k: long }, []])
  })

  it('takes away no part of a merged value before some provider has all of it', async () => {
    const [phone, tablet, all] = ['["a","b"]', '["c","d"]', '["a","b","c","d"]']
    /** The key-value store has what one device has added, and no room for the rest. */
    const merging = (recordMaxBytes = 100) => {
      const opened = device(['icloudKV', 'cloudKit'], {
        resolve: resolveByUnion(), tiering: { kvMaxBytes: 10, recordMaxBytes },
      })
      opened.providers.forEach((p, i) => p.seed({ k: [phone, tablet][i] }))
      return opened
    }
    const { store, stored } = merging()
    expect(await store.getItem('k')).toBe(all)
    await repaired()
    expect(stored()).toEqual([{}, { k: all }])

    // CloudKit does not take it, does not get it because the app is killed, or has no room for it either.
    for (const prevent of [
      p => p.setFault('setItem', offline),
      p => p.setFault('setItem', full),
      p => void hold(p, 'setItem'),
      null,
    ] satisfies (((p: MemoryProvider) => void) | null)[]) {
      const { providers: [, cloud], store, stored } = merging(prevent == null ? 12 : undefined)
      prevent?.(cloud)
      expect(await store.getItem('k')).toBe(all)
      await repaired()
      expect(stored()).toEqual([{ k: phone }, { k: tablet }])
    }

    // Nor is one given up that is still to be sent, while nothing may be copied.
    const union = resolveByUnion()
    const { providers: [a, b, c], store: queued } = device(['a', 'b', 'c'], { resolve: found => union(found) })
    b.seed({ k: tablet })
    c.setFault('getItem', offline)
    await whileFailing([a], () => queued.setItem('k', phone))
    expect(await queued.getItem('k')).toBe(all)
    await repaired()
    expect(queued.pendingWrites()).toMatchObject([{ provider: 'a', value: phone }])
  })

  it('gives way to a save or a removal, whenever that is made', async () => {
    const write = { save: 'newest', removal: null }
    await each(write, async (value) => {
      const make = (store: CloudStore) => (value == null ? store.removeItem('k') : store.setItem('k', value))
      const method = value == null ? 'removeItem' : 'setItem'
      const end = value == null ? {} : { k: value }
      const options = { writeMode: 'mirror' } as const

      // Running already when the read begins.
      const running = await twoCopies(options)
      const held = hold(running.a, method)
      const first = make(running.store)
      await held.started
      await running.store.getItem('k')
      held.release()
      await first
      await repaired()
      expect(running.stored()).toEqual([end, end])

      // Made after the read has looked.
      const during = await twoCopies(options)
      let second: Promise<unknown> | undefined
      around(during.b, 'getItemWithMeta', { after: () => {
        second ??= make(during.store)
      } })
      await during.store.getItem('k')
      await second
      await repaired()
      expect(during.stored()).toEqual([end, end])

      // Queued before, and delivered after the read has looked, which it does not for a removal.
      const queued = await twoCopies(options)
      await whileFailing([queued.a, queued.b], () => make(queued.store))
      around(queued.b, 'getItemWithMeta', { after: () => queued.store.flushOutbox() })
      await queued.store.getItem('k')
      await repaired()
      await queued.store.flushOutbox()
      expect(queued.stored()).toEqual([end, end])
    })
  })

  it('does not bring back a key whose removal is still to be made somewhere', async () => {
    for (const failing of [[0], [1], [0, 1]]) {
      const { providers, store, stored } = await twoCopies({ writeMode: 'mirror' })
      await whileFailing(failing.map(i => providers[i]), () => store.removeItem('k'))
      expect(await store.getItem('k')).toBeNull()
      await repaired()
      await store.flushOutbox()
      expect(stored()).toEqual([{}, {}])
    }
  })

  it('takes the place of an older value still to be sent, and not of a newer one', async () => {
    const { providers: [a, b], store, stored } = device(['a', 'b'], {
      writeMode: 'mirror', resolve: resolveByTimestamp(),
    })
    await whileFailing([a], () => store.setItem('k', stamped(1)))
    // From another device.
    await b.setItem('k', stamped(5))
    expect(await store.getItem('k')).toBe(stamped(5))
    await repaired()
    expect([...stored(), store.pendingWrites()]).toEqual([{ k: stamped(5) }, { k: stamped(5) }, []])

    await whileFailing([a], () => store.setItem('k', stamped(9)))
    await store.getItem('k')
    await repaired()
    expect(a.dump()).toEqual({ k: stamped(5) })
    expect(store.pendingWrites()).toMatchObject([{ provider: 'a', value: stamped(9) }])
  })

  it('has nothing older to spread, once a provider has turned a newer value down or is late with it', async () => {
    const { a, b, store, stored } = await twoCopies({ writeMode: 'mirror' })
    await whileFailing([a], () => store.setItem('k', '1'))
    await wait(2)
    await whileFailing([a], () => store.setItem('k', '2'), full)
    await wait(2)
    await store.flushOutbox()
    expect(await store.getItem('k')).toBe('2')
    await repaired()
    expect(b.dump()).toEqual({ k: '2' })

    // Stored at once and answered late, with an older value on its way elsewhere.
    b.setAvailable(false)
    await whileFailing([a], () => store.setItem('k', '3'))
    b.setAvailable(true)
    around(b, 'setItem', { after: () => wait(20) })
    const save = store.setItem('k', '4')
    await wait(5)
    await store.flushOutbox()
    await save
    expect(await store.getItem('k')).toBe('4')
    await repaired()
    expect(stored()).toEqual([{ k: '4' }, { k: '4' }])
  })
})
