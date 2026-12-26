import { ErrorCode } from '../errors'
import type { MemoryProvider } from '../providers/memory'
import { resolveByModifiedAt } from '../resolvers'
import type { CloudStore } from '../store'
import type { CloudStoreOptions, OutboxEntry } from '../types'
import { around, codeOf, device, expired, offline, readings, whileFailing } from './device'
import { each, onOwnClock, wait } from './fakes'

/**
 * A key that is removed while one of the providers is signed out, turns the
 * user away or cannot be reached. It must not come back from there.
 */

onOwnClock()

const { ACCOUNT_RESTRICTED, AUTH_EXPIRED, NETWORK_UNAVAILABLE, NOT_SIGNED_IN } = ErrorCode
const dropped = { reason: 'accountChanged', entry: { provider: 'a', key: 'k', value: null } }
const switched = { status: 'available', identityChanged: true } as const

/** `k` is at both providers, and the first one has been used. */
async function kept(options: Partial<CloudStoreOptions> = {}, accountId: string | null = null) {
  const all = device(['a', 'b'], { writeMode: 'mirror', ...options })
  const [a, b] = all.providers
  a.setAccountId(accountId)
  await all.store.setItem('k', 'v')
  a.seed({ k: 'v' })
  b.seed({ k: 'v' })
  return { ...all, a, b }
}

/** Every way there is to look for `k`, with whether it is there. */
const looks: Record<string, (store: CloudStore) => Promise<boolean>> = {
  getItem: async store => (await store.getItem('k')) != null,
  multiGet: async store => (await store.multiGet(['k', 'x']))[0][1] != null,
  getAllKeys: async store => (await store.getAllKeys()).includes('k'),
  getAllItems: async store => 'k' in await store.getAllItems(),
  migrate: async store => (await store.migrate({ from: 'a', to: 'b' })).copied.includes('k'),
}

describe('a removal that one provider cannot make now', () => {
  it('counts at once for every read, and is made as soon as that works again', async () => {
    const fails = (code: ErrorCode) => (a: MemoryProvider) => {
      a.setFault('removeItem', { code })
      return () => a.setFault('removeItem', null)
    }
    await each<(a: MemoryProvider) => () => void>({
      'signed out': (a) => {
        a.setAvailable(false)
        return () => a.setAvailable(true)
      },
      'turned away': fails(AUTH_EXPIRED),
      'nobody signed in': fails(NOT_SIGNED_IN),
      'restricted': fails(ACCOUNT_RESTRICTED),
      'offline': fails(NETWORK_UNAVAILABLE),
    }, async (cause) => {
      const ways: ((store: CloudStore) => Promise<unknown>)[] = [
        store => store.removeItem('k'), store => store.multiRemove(['k']), store => store.clear(),
      ]
      for (const writeMode of ['failover', 'mirror'] as const)
        for (const remove of ways) {
          const { a, store, stored } = await kept({ writeMode })
          const end = cause(a)
          await remove(store)
          expect(store.pendingWrites()).toMatchObject([{ provider: 'a', key: 'k', value: null }])
          end()
          for (const [name, look] of Object.entries(looks)) expect([name, await look(store)]).toEqual([name, false])
          expect(await store.flushOutbox()).toMatchObject({ drained: 1, remaining: 0 })
          expect(stored()).toEqual([{}, {}])
        }
    })
  })

  it('takes the place of a value that is still to be sent there', async () => {
    const { a, store, stored } = await kept()
    await whileFailing([a], () => store.setItem('k', 'newer'))
    await whileFailing([a], () => store.removeItem('k'), expired)
    expect(store.pendingWrites()).toMatchObject([{ provider: 'a', key: 'k', value: null }])
    await store.flushOutbox()
    expect(stored()).toEqual([{}, {}])
  })

  it('rejects when no provider has made it, and the key stays', async () => {
    const { a, b, store } = await kept()
    a.setFault('removeItem', { code: NOT_SIGNED_IN })
    b.setFault('removeItem', expired)
    expect(await codeOf(store.removeItem('k'))).toBe(NOT_SIGNED_IN)
    expect(store.pendingWrites()).toEqual([])
    expect(await readings(store)).toEqual(['v', 'v', 'v'])

    // Where one of them is only offline, it waits for both.
    b.setFault('removeItem', offline)
    await store.removeItem('k')
    expect(store.pendingWrites()).toMatchObject(['b', 'a'].map(provider => ({ provider, key: 'k', value: null })))
    expect(await readings(store)).toEqual([null, null, null])
  })

  it('of a batch waits for the keys only that another provider has removed', async () => {
    const { a, b, store } = await kept()
    for (const p of [a, b]) p.seed({ k: '1', l: '2' })
    delete b.multiRemove
    a.setFault('removeItem', expired)
    b.setFault('removeItem', { code: NOT_SIGNED_IN, only: key => key === 'l' })
    expect(await codeOf(store.multiRemove(['k', 'l']))).not.toBe('done')
    expect(store.pendingWrites()).toMatchObject([{ provider: 'a', key: 'k', value: null }])
    expect(await store.getAllKeys()).toEqual(['l'])
  })

  it('is for a provider that has been used only', async () => {
    const { providers: [a, b], store } = device(['a', 'b'], { writeMode: 'mirror' })
    a.setAvailable(false)
    b.seed({ k: 'v' })
    await store.removeItem('k')
    expect(store.pendingWrites()).toEqual([])
  })
})

describe('whose removal it is', () => {
  it('is known by the account, or else by the run that made it, which does not write it down', async () => {
    await each<(a: MemoryProvider) => void>({
      'names nobody': a => a.setAccountId(null),
      'cannot name anybody': a => void delete a.getAccountId,
    }, async (prepare) => {
      const { a, store, open, written, dropped: lost } = await kept()
      prepare(a)
      a.setAvailable(false)
      await store.removeItem('k')
      expect(store.pendingWrites()).toMatchObject([{ provider: 'a', key: 'k', value: null, sessionOnly: true }])
      expect(written()).toBe('[]')
      // It ends with the run.
      store.dispose()
      expect(lost).toMatchObject([dropped])
      a.setAvailable(true)
      await store.flushOutbox()
      expect(await open().getItem('k')).toBe('v')
    })

    const { a, store, written } = await kept({}, 'alice')
    a.setAvailable(false)
    await store.removeItem('k')
    expect(store.pendingWrites()).toEqual([expect.not.objectContaining({ sessionOnly: true })])
    expect(JSON.parse(written())).toMatchObject([{ provider: 'a', key: 'k', value: null, accountId: 'alice' }])
  })

  it('is whoever was there last, also if they cannot be asked now, unless there are several', async () => {
    const { a, store, open, dropped: lost } = await kept({}, 'alice')
    store.dispose()
    // The other provider cannot say who it is. So far there is nobody but her.
    const second = open()
    // It is enough that she has read something.
    await second.getItem('k')
    a.setAvailable(false)
    await second.removeItem('k')
    expect(second.pendingWrites()).toMatchObject([{ provider: 'a', accountId: 'alice' }])
    second.dispose()

    /** The sign-in has expired by the next launch, so nobody can be named. */
    const removeExpired = async (): Promise<OutboxEntry[]> => {
      a.setAccountId(null)
      a.setAvailable(true)
      a.setFault('removeItem', expired)
      const next = open()
      await next.setItem('k', 'v')
      await next.removeItem('k')
      a.setFault('removeItem', null)
      next.dispose()
      return next.pendingWrites()
    }
    const [left, ...rest] = await removeExpired()
    expect([left, rest]).toMatchObject([{ provider: 'a', key: 'k', value: null, accountId: 'alice' }, []])
    expect(left.sessionOnly).toBeUndefined()

    lost.length = 0
    a.setAccountId('bob')
    const third = open()
    await third.flushOutbox()
    expect([a.dump(), lost]).toMatchObject([{ k: 'v' }, [dropped]])
    // Now it can be either of them.
    a.setAvailable(false)
    await third.removeItem('k')
    expect(third.pendingWrites()).toEqual([])
    third.dispose()
    expect(await removeExpired()).toEqual([])
  })

  it('is not the next user, who signs in while it is on its way', async () => {
    for (const accountId of [null, 'alice']) {
      const { a, b, store, stored } = await kept({}, accountId)
      a.setFault('removeItem', expired)
      around(b, 'removeItem', { before: () => wait(15) })
      const removal = store.removeItem('k')
      // One provider has turned it away by now, the other one has yet to answer.
      await wait(5)
      if (accountId != null) a.setAccountId('bob')
      a.emitAccountChange(switched)
      const save = store.setItem('other', 'x')
      await removal
      await save
      expect(store.pendingWrites()).toEqual([])
      expect(stored()).toEqual([{ k: 'v', other: 'x' }, { other: 'x' }])
    }
  })

  it('does not hide a key of another user, whether the switch is reported or not', async () => {
    for (const isReported of [true, false])
      for (const fault of [offline, expired]) {
        const { a, store, dropped: lost } = await kept({}, 'alice')
        if (!isReported) delete a.onAccountChange
        await whileFailing([a], () => store.removeItem('k'), fault)
        expect(await store.getItem('k')).toBeNull()
        a.setAccountId('bob')
        a.seed({ k: 'of bob' })
        if (isReported) a.emitAccountChange(switched)
        expect(await readings(store)).toEqual(['of bob', 'of bob', 'of bob'])
        expect(await store.getAllKeys()).toEqual(['k'])
        await store.flushOutbox()
        expect([a.dump(), lost]).toMatchObject([{ k: 'of bob' }, [dropped]])
        store.dispose()
      }
  })
})

describe('after a restart', () => {
  /** `k` was removed in the run before, while the first provider was signed out or offline. */
  async function removedBefore(options: Partial<CloudStoreOptions>, accountId: string | null = 'alice') {
    const all = await kept(options, accountId)
    if (accountId != null) all.a.setAvailable(false)
    await (accountId == null
      ? whileFailing([all.a], () => all.store.removeItem('k'))
      : all.store.removeItem('k'))
    all.store.dispose()
    all.a.setAvailable(true)
    return all
  }

  it('the key is gone before anything is flushed, however late the provider says who is there', async () => {
    // As on a phone, where the account is known a moment after a read has begun, or only after it.
    const answers = [[2, 6], [6, 0]]
    await each(looks, async (look) => {
      for (const options of [{}, { resolve: resolveByModifiedAt() }])
        for (const [naming, reading] of answers) {
          const { a, open, stored } = await removedBefore(options)
          a.getAccountId = () => wait(naming).then(() => 'alice')
          for (const read of ['getItem', 'getItemWithMeta', 'multiGet', 'multiGetWithMeta', 'getAllKeys'] as const)
            around(a, read, { before: () => wait(reading) })
          const store = open()
          expect(await look(store)).toBe(false)
          await wait(2)
          // Nor has a repair or the migration brought it to the other one.
          expect(stored()).toEqual([{ k: 'v' }, {}])
          store.dispose()
        }
    })
  })

  it('also at a provider that never named anybody, when only the network was missing', async () => {
    await each<(a: MemoryProvider) => void>({
      'names nobody': () => undefined,
      'cannot name anybody': a => void delete a.getAccountId,
      'names somebody now': (a) => {
        a.getAccountId = () => wait(5).then(() => 'alice')
      },
    }, async (prepare) => {
      const { a, open, stored } = await removedBefore({}, null)
      prepare(a)
      const store = open()
      expect(await readings(store)).toEqual([null, null, null])
      expect(await store.getAllKeys()).toEqual([])
      await store.flushOutbox()
      expect(stored()).toEqual([{}, {}])
    })
  })

  it('it is there for another user, and stays', async () => {
    const { a, open, dropped: lost } = await removedBefore({})
    a.setAccountId('bob')
    const store = open()
    expect(await readings(store)).toEqual(['v', 'v', 'v'])
    await store.flushOutbox()
    expect([a.dump(), lost]).toMatchObject([{ k: 'v' }, [dropped]])
  })
})
