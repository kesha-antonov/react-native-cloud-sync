import { ErrorCode } from '../errors'
import { createGoogleDriveProvider } from '../providers/googleDrive'
import { resolveByModifiedAt, resolveByPreferenceOrder, resolveByTimestamp, resolveByUnion } from '../resolvers'
import type { CloudStore } from '../store'
import type { CloudStoreOptions } from '../types'
import { around, codeOf, device, offline, readings, whileFailing } from './device'
import { each, fakeDrives, onOwnClock, wait } from './fakes'

/**
 * What a read gives while a write of this device still waits in the queue.
 * `setItem` has resolved by then, so the app may count on it. A read that gave
 * the old copy made an app that changes what it has read lose the change for good.
 */

onOwnClock()

const newest = resolveByTimestamp('at')
const at = (time: number, more = {}): string => JSON.stringify({ at: time, ...more })

describe('a read gives what is still queued', () => {
  it('of several writes the last, and in every way there is to read', async () => {
    const { providers: [a], store, open } = device()
    a.setAccountId('alice')
    a.seed({ k: 'old' })
    await whileFailing([a], async () => {
      for (const value of ['1', null, '2']) {
        await (value == null ? store.removeItem('k') : store.setItem('k', value))
        expect(await readings(store)).toEqual([value, value, value])
      }
    })
    expect(await readings(open())).toEqual(['2', '2', '2'])
    // There was no need to ask for the copy it is going to replace.
    expect(a.calls.getItem).toBe(0)
    store.discardPendingWrites()
    expect(await readings(store)).toEqual(['old', 'old', 'old'])
  })

  it('so that a change made on top of it keeps it', async () => {
    const { providers: [a], store } = device()
    a.seed({ list: '["one"]' })
    const add = async (item: string): Promise<void> =>
      store.setItem('list', JSON.stringify([...JSON.parse((await store.getItem('list'))!) as string[], item]))
    await whileFailing([a], () => add('two'))
    await add('three')
    await store.flushOutbox()
    expect(a.dump()).toEqual({ list: '["one","two","three"]' })
  })

  it('with nothing to be reached, as long as somebody is signed in', async () => {
    const { providers: [a], store } = device(['a'])
    a.seed({ x: '1', y: '2' })
    await whileFailing([a], () => store.setItem('k', 'new'))
    const asked = jest.spyOn(a, 'multiGet')
    expect(await store.multiGet(['x', 'k', 'y'])).toEqual([['x', '1'], ['k', 'new'], ['y', '2']])
    expect(asked.mock.calls).toEqual([[['x', 'y']]])

    a.setFault('getItem', offline)
    expect([await store.getItem('k'), await store.multiGet(['k'])]).toEqual(['new', [['k', 'new']]])
    await expect(store.multiGet(['k', 'x', 'y'])).rejects
      .toMatchObject({ ...offline, failures: [{ key: 'x' }, { key: 'y' }] })
    await expect(store.multiGet(['x', 'y'])).rejects.toMatchObject({ ...offline, failures: undefined })
    a.setAvailable(false)
    expect(await codeOf(store.getItem('k'))).toBe(ErrorCode.NOT_SIGNED_IN)
  })

  it('decoded, or not at all where that cannot be done', async () => {
    let password = 'right'
    const codec = { encode: (v: string) => `<${v}>`, decode: (v: string) => {
      if (password === 'wrong') throw new Error('wrong password')
      return v.slice(1, -1)
    } }
    for (const resolve of [undefined, resolveByPreferenceOrder]) {
      password = 'right'
      const { providers: [a], store } = device(['a'], { codec, resolve })
      await whileFailing([a], () => store.setItem('k', 'new'))
      expect(store.pendingWrites()).toMatchObject([{ value: '<new>' }])
      expect(await readings(store)).toEqual(['new', 'new', 'new'])
      password = 'wrong'
      await expect(store.getItem('k')).rejects.toThrow('wrong password')
      await expect(store.multiGet(['k'])).rejects.toThrow('wrong password')
    }
  })

  it('in a listing, also when a flush overtakes it or a provider cannot list', async () => {
    const { providers: [a, b], store, stored } = device()
    a.seed({ old: '1', gone: '2' })
    b.seed({ there: '3' })
    await whileFailing([a, b], async () => {
      await store.setItem('new', '4')
      await store.removeItem('gone')
    })
    expect((await store.getAllKeys()).sort()).toEqual(['new', 'old', 'there'])
    expect(await store.getAllItems()).toEqual({ old: '1', there: '3', new: '4' })
    a.setFault('getAllKeys', offline)
    expect((await store.getAllKeys()).sort()).toEqual(['new', 'there'])
    b.setFault('getAllKeys', offline)
    expect(await codeOf(store.getAllKeys())).toBe(offline.code)

    for (const p of [a, b]) p.setFault('getAllKeys', null)
    // The provider answers with what it had when it was asked.
    around(a, 'getAllKeys', { after: () => store.flushOutbox() })
    expect((await store.getAllKeys()).sort()).toEqual(['new', 'old', 'there'])
    expect([...stored(), store.pendingWrites()]).toEqual([{ old: '1', new: '4' }, { there: '3' }, []])
  })

  it('in a migration, which takes what the source is about to get', async () => {
    for (const batched of [true, false]) {
      const { providers: [a, b], store } = device(['a', 'b'], { providers: ['a'] })
      if (!batched) store.registerProvider({ ...a, multiGet: undefined })
      a.seed({ k: 'old', same: '1', gone: '2' })
      await whileFailing([a], async () => {
        await store.multiSet([['k', 'new'], ['only', 'queued']])
        await store.removeItem('gone')
      })
      const { copied, failed } = await store.migrate({ from: 'a', to: 'b' })
      expect([copied.sort(), failed]).toEqual([['k', 'only', 'same'], []])
      expect(b.dump()).toEqual({ k: 'new', only: 'queued', same: '1' })
    }
  })
})

describe('a resolver chooses from what is queued as well', () => {
  it('right before the copy it is to replace', async () => {
    const seen: string[][] = []
    const { providers: [a, b], store } = device(['a', 'b'], {
      repairOnRead: false,
      resolve: (candidates) => {
        seen.push(candidates.map(c => `${c.provider} ${c.value}`))
        return candidates[0].value
      },
    })
    a.seed({ k: 'old a', gone: '1' })
    b.seed({ k: 'old b', gone: '2' })
    await whileFailing([a, b], async () => {
      await store.setItem('k', 'new')
      await store.removeItem('gone')
    })
    expect([await store.getItem('k'), await store.multiGet(['k'])]).toEqual(['new', [['k', 'new']]])
    // A write in failover is queued for the first provider alone.
    expect(seen).toEqual([['a new', 'a old a', 'b old b'], ['a new', 'a old a', 'b old b']])
    expect(await readings(store, 'gone')).toEqual([null, null, null])
  })

  it('and merges it with what another device has added', async () => {
    const { providers: [a], store } = device(['a'], { resolve: resolveByUnion() })
    a.seed({ k: '["one"]' })
    await whileFailing([a], () => store.setItem('k', '["one","mine"]'))
    await a.setItem('k', '["one","theirs"]')
    const items = (json: string | null): string[] => (JSON.parse(json!) as string[]).sort()
    expect(items(await store.getItem('k'))).toEqual(['mine', 'one', 'theirs'])
    await wait(5)
    await store.flushOutbox()
    expect(items(a.dump().k)).toEqual(['mine', 'one', 'theirs'])
  })

  it('and by its date, which a provider without dates does not have', async () => {
    const { providers: [a, b], store, stored } = device(['a', 'b'], {
      writeMode: 'mirror', resolve: resolveByModifiedAt(),
    })
    store.registerProvider({ ...a, getItemWithMeta: undefined, multiGetWithMeta: undefined })
    for (const p of [a, b]) p.seed({ k: 'old' })
    await wait(2)
    await whileFailing([b], () => store.setItem('k', 'new'))
    expect(await store.getItem('k')).toBe('new')
    await wait(5)
    // The older copy has a date, and did not replace the newer one that has none.
    expect(a.dump()).toEqual({ k: 'new' })
    await store.flushOutbox()
    expect(stored()).toEqual([{ k: 'new' }, { k: 'new' }])
  })

  it('and repairs the others with it, but not where the copy cannot be read', async () => {
    const reads = [(s: CloudStore) => s.getItem('k'), (s: CloudStore) => s.multiGet(['k']).then(([[, value]]) => value)]
    for (const read of reads) {
      const { providers: [a, b], store, stored } = device(['a', 'b'], { resolve: newest })
      for (const p of [a, b]) p.seed({ k: at(1) })
      await whileFailing([a], () => store.setItem('k', at(2)))
      a.setFault('getItem', offline)
      expect(await read(store)).toBe(at(2))
      await wait(5)
      expect([...stored(), store.pendingWrites().length]).toEqual([{ k: at(1) }, { k: at(2) }, 1])
      await store.flushOutbox()
      expect(a.dump()).toEqual({ k: at(2) })
    }
  })

  it('but does not hand it on when the app gives it up before the repair', async () => {
    // The repair is still encoding it by then.
    const codec = { encode: (v: string) => wait(5).then(() => v), decode: (v: string) => v }
    const { providers: [a, b], store, stored } = device(['a', 'b'], { resolve: newest, codec })
    for (const p of [a, b]) p.seed({ k: at(1) })
    await whileFailing([a], () => store.setItem('k', at(2)))
    expect(await store.getItem('k')).toBe(at(2))
    store.discardPendingWrites()
    await wait(15)
    expect(stored()).toEqual([{ k: at(1) }, { k: at(1) }])
  })
})

describe('what is queued is read by the user it belongs to only', () => {
  const readAll = async (store: CloudStore): Promise<unknown> => ({
    one: await store.getItem('k'),
    many: await store.multiGet(['k', 'gone']),
    items: await store.getAllItems(),
  })
  const MINE = { one: 'new', many: [['k', 'new'], ['gone', null]], items: { k: 'new' } }
  const BOBS = { one: 'bob', many: [['k', 'bob'], ['gone', 'bob']], items: { k: 'bob', gone: 'bob' } }
  const change = async (store: CloudStore): Promise<void> => {
    await store.setItem('k', 'new')
    await store.removeItem('gone')
  }

  it('at a provider that does not report another user, whoever was known when', async () => {
    for (const options of [{}, { resolve: resolveByPreferenceOrder, repairOnRead: false }])
      for (const isKnownBefore of [true, false]) {
        const drives = fakeDrives({ a1: 'alice', a2: 'alice', b1: 'bob' })
        let token = 'a1'
        const { open } = device([], { providers: ['googleDrive'], ...options })
        const start = (): CloudStore => {
          const store = open()
          store.registerProvider(createGoogleDriveProvider({
            getAccessToken: () => token, fetchImpl: drives.fetchImpl,
          }))
          return store
        }
        const store = start()
        for (const key of ['k', 'gone']) {
          drives.seed('alice', key, 'old')
          drives.seed('bob', key, 'bob')
        }
        if (isKnownBefore) await store.getItem('k')
        drives.state.offline = true
        await change(store)
        drives.state.offline = false

        for (const who of ['a1', 'b1', 'a2']) {
          token = who
          expect([who, await readAll(store)]).toEqual([who, who === 'b1' ? BOBS : MINE])
          if (isKnownBefore) expect([who, await readAll(start())]).toEqual([who, who === 'b1' ? BOBS : MINE])
        }
        if (isKnownBefore) {
          token = 'b1'
          drives.state.namesNobody = true
          expect(await readAll(store)).toEqual(BOBS)
          drives.state.namesNobody = false
          token = 'a2'
        }
        // Neither lost nor handed over.
        await store.flushOutbox()
        expect([drives.valuesOf('alice'), drives.valuesOf('bob')]).toEqual([{ k: 'new' }, { k: 'bob', gone: 'bob' }])
      }
  })

  it('at one that does, with or without word of the switch', async () => {
    for (const isTold of [true, false]) {
      const { providers: [a], store, open } = device(['a'])
      a.setAccountId('alice')
      a.seed({ k: 'old', gone: 'old' })
      await store.getItem('k')
      await whileFailing([a], () => change(store))
      expect(await readAll(store)).toEqual(MINE)
      a.setAccountId('bob')
      a.seed({ k: 'bob', gone: 'bob' })
      if (isTold) a.emitAccountChange({ identityChanged: true, status: 'available' })
      expect(await readAll(isTold ? store : open())).toEqual(BOBS)
      expect(await readAll(store)).toEqual(BOBS)
    }
  })

  it('and while nobody can be told, by the run that made it, or if nobody was ever named', async () => {
    for (const isOnRecord of [true, false]) {
      const { providers: [a], open } = device(['a'])
      a.seed({ k: 'old', gone: 'old' })
      if (isOnRecord) {
        a.setAccountId('alice')
        await open().getItem('k')
        await wait(2)
        a.setAccountId(null)
      }
      const store = open()
      await whileFailing([a], () => change(store))
      expect(store.pendingWrites().map(e => e.accountId)).toEqual([undefined, undefined])
      expect(await readAll(store)).toEqual(MINE)
      expect(await open().multiGet(['k', 'gone']))
        .toEqual(isOnRecord ? [['k', 'old'], ['gone', 'old']] : [['k', 'new'], ['gone', null]])
    }
  })

  it('and a repair for another one leaves it alone', async () => {
    const drives = fakeDrives({ a1: 'alice', b1: 'bob' })
    let token = 'a1'
    const { providers: [, other], store, written } = device(['googleDrive', 'other'], { resolve: newest })
    store.registerProvider(createGoogleDriveProvider({ getAccessToken: () => token, fetchImpl: drives.fetchImpl }))
    await store.getItem('k')
    drives.state.offline = true
    await store.setItem('k', at(9, { of: 'alice' }))
    drives.state.offline = false
    token = 'b1'
    drives.seed('bob', 'k', at(1))
    other.seed({ k: at(2) })
    expect(await store.getItem('k')).toBe(at(2))
    await wait(5)
    expect(other.dump()).toEqual({ k: at(2) })
    expect(JSON.parse(written())).toMatchObject([{ accountId: 'alice', value: at(9, { of: 'alice' }) }])
  })
})

it('a read that another user\'s sign-in overtakes rejects, and gives nothing of either', async () => {
  await each({
    getItem: (store: CloudStore) => store.getItem('k'),
    multiGet: (store: CloudStore) => store.multiGet(['k']),
    getAllKeys: (store: CloudStore) => store.getAllKeys(),
    getAllItems: (store: CloudStore) => store.getAllItems(),
  }, async (read) => {
    for (const resolve of [undefined, resolveByPreferenceOrder]) {
      const { providers: [a, b], store } = device(['a', 'b'], { resolve })
      a.seed({ k: 'of the one before' })
      b.seed({ k: 'of the next one' })
      await whileFailing([a], () => store.setItem('secret name', 'x'))
      let isTold = false
      for (const method of ['getItem', 'getItemWithMeta', 'multiGet', 'multiGetWithMeta', 'getAllKeys'] as const)
        around(a, method, { after: () => {
          if (!isTold) a.emitAccountChange({ identityChanged: true, status: 'available' })
          isTold = true
        } })
      expect(await codeOf(read(store))).toBe(ErrorCode.CANCELLED)
      expect(await store.getItem('k')).toBe('of the one before')
    }
  })
})

it('a removal still to be made stays one in failover when a new value goes elsewhere, and not in mirror', async () => {
  await each<CloudStoreOptions['writeMode']>({ failover: 'failover', mirror: 'mirror' }, async (writeMode) => {
    const { providers: [a, b], store, stored } = device(['a', 'b'], { writeMode })
    a.seed({ k: 'old' })
    b.seed({ k: 'older' })
    await whileFailing([b], () => store.removeItem('k'))
    expect(store.pendingWrites()).toMatchObject([{ provider: 'b', value: null }])
    // Not reached by the next write, as it is signed out by then.
    b.setAvailable(false)
    await store.setItem('k', 'new')
    b.setAvailable(true)
    expect(await store.getItem('k')).toBe('new')
    await store.flushOutbox()
    // A copy in failover would be out of date with the next write.
    expect(stored()).toEqual([{ k: 'new' }, writeMode === 'mirror' ? { k: 'new' } : {}])
  })
})

it('a store without an outbox reads what the providers have', async () => {
  const { providers: [a], store } = device(['a'], { outbox: false })
  a.seed({ k: 'old' })
  a.setFault('setItem', offline)
  expect(await codeOf(store.setItem('k', 'new'))).toBe(offline.code)
  expect([store.pendingWrites(), ...await readings(store)]).toEqual([[], 'old', 'old', 'old'])
})
