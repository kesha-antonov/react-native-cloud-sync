import { CloudSyncError, ErrorCode } from '../errors'
import type { CloudStore } from '../store'
import type { AccountChangeEvent, CloudStoreOptions, OutboxEntry } from '../types'
import { around, codeOf, device, later, offline, whileFailing } from './device'
import { each, onOwnClock, wait } from './fakes'

/**
 * Several users of one device. What one of them has queued or begun must not
 * reach the next one, and is not to be lost when it is the same user again.
 */

onOwnClock()

const switched = { status: 'available', identityChanged: true } as const
const dropped = { reason: 'accountChanged' }

/** One provider that keeps the data of each user apart, as a real one does. Alice is there first. */
function shared(options: Partial<CloudStoreOptions> = {}) {
  const all = device(['a'], options)
  const [a] = all.providers
  const data: Record<string, Record<string, string>> = { alice: {}, bob: {} }
  let who = 'alice'
  a.setAccountId('alice')
  return {
    ...all, a,
    /** Not `named`: signed in, though the provider cannot say as whom, as when offline. */
    signIn: (next: string, named = true): void => {
      data[who] = a.dump()
      who = next
      a.seed(data[next])
      a.setAccountId(named ? next : null)
    },
    of: (name: string): Record<string, string> => (name === who ? a.dump() : data[name]),
  }
}

/** Alice saves something and closes the app. */
async function afterAlice() {
  const all = shared()
  await all.store.setItem('note', 'of alice')
  all.store.dispose()
  return all
}

it('what the store has noted of accounts can be unreadable, which is the same as nothing', async () => {
  for (const broken of ['{', 'null', '5', '[null, 1]']) {
    const { a, store, outboxStorage, open } = shared()
    store.dispose()
    for (const key of ['rncs.accounts.v1', 'rncs.together.v1']) outboxStorage.set(key, broken)
    const next = open()
    await whileFailing([a], () => next.setItem('k', 'v'))
    expect(await next.getItem('k')).toBe('v')
    expect(await next.flushOutbox()).toMatchObject({ drained: 1, remaining: 0 })
  }
})

describe('a provider reports another user', () => {
  it('and the queue is dropped, the caches go, and the app hears of it once', async () => {
    for (const isSubscribed of [true, false]) {
      const { providers: [a, b], store, dropped: lost } = device(['icloudKV', 'cloudKit'], { writeMode: 'mirror' })
      const events: AccountChangeEvent[] = []
      if (isSubscribed) store.onAccountChange(e => events.push(e))
      await whileFailing([a, b], () => store.setItem('k', 'v'))

      // The same user has their connection back. That is what the queue is for.
      a.emitAccountChange({ status: 'available', identityChanged: false })
      expect([store.pendingWrites().length, a.cacheClears]).toEqual([2, 0])

      // One sign-in, which each provider words in its own way.
      a.emitAccountChange({ status: 'noAccount', identityChanged: true })
      b.emitAccountChange(switched)
      expect([store.pendingWrites().length, a.cacheClears, b.cacheClears]).toEqual([0, 1, 1])
      expect(lost).toMatchObject([dropped, dropped])
      if (!isSubscribed) continue
      expect(events).toMatchObject([
        { provider: 'icloudKV', status: 'available', identityChanged: false },
        { provider: 'icloudKV', status: 'noAccount', identityChanged: true },
      ])
      b.emitAccountChange({ status: 'restricted', identityChanged: false })
      expect(events).toHaveLength(3)
    }
  })

  it('and a write that is under way is neither sent nor queued for them', async () => {
    const slowly = { encode: (v: string) => wait(10).then(() => v), decode: (v: string) => v }
    const encoding = shared({ codec: slowly })
    const write = codeOf(encoding.store.setItem('k', 'of alice'))
    await wait(2)
    encoding.a.emitAccountChange(switched)
    expect([await write, encoding.of('alice')]).toEqual([ErrorCode.CANCELLED, {}])

    const failing = shared()
    failing.a.setFault('setItem', offline)
    around(failing.a, 'setItem', { before: () => failing.a.emitAccountChange(switched) })
    expect(await codeOf(failing.store.setItem('k', 'of alice'))).not.toBe('done')
    expect(failing.store.pendingWrites()).toEqual([])
  })

  it('and what was left to do there is reported, however the request has ended', async () => {
    const pairs: [string, string][] = [['k', '2'], ['l', '2']]
    const calls = {
      setItem: (store: CloudStore) => store.setItem('k', '2'),
      removeItem: (store: CloudStore) => store.removeItem('k'),
      multiSet: (store: CloudStore) => store.multiSet(pairs),
      multiRemove: (store: CloudStore) => store.multiRemove(['k', 'l']),
      clear: (store: CloudStore) => store.clear(),
    }
    for (const isNamed of [true, false])
      for (const code of [ErrorCode.CANCELLED, offline.code])
        await each(calls, async (call, name) => {
          const { providers: [a, b], store, dropped: lost, stored } = device(['a', 'b'], { writeMode: 'mirror' })
          for (const p of [a, b]) {
            p.setAccountId('alice')
            p.seed({ k: '1', l: '1' })
          }
          if (!isNamed) delete b.getAccountId
          around(b, name === 'clear' ? 'multiRemove' : name as 'setItem', { before: () => {
            b.emitAccountChange(switched)
            throw new CloudSyncError(code, 'too late')
          } })
          expect(await codeOf(call(store))).toBe('done')
          const value = name.endsWith('Set') || name === 'setItem' ? '2' : null
          const keys = name.endsWith('Item') ? ['k'] : ['k', 'l']
          expect(lost).toMatchObject(keys.map(key => ({ ...dropped, entry: { provider: 'b', key, value } })))
          expect([store.pendingWrites(), stored()[1]]).toEqual([[], { k: '1', l: '1' }])
        })
  })

  it('and that says nothing of the user of another one that speaks for itself', async () => {
    // By name, or only by reporting its own switches.
    for (const isNamed of [true, false])
      for (const isFirst of [true, false]) {
        const { providers, store, dropped: lost } = device(['icloudKV', 'dropbox'], { writeMode: 'mirror' })
        const [there, here] = isFirst ? providers : [...providers].reverse()
        for (const p of providers) p.setAccountId('alice')
        if (!isNamed) delete providers[1].getAccountId
        await store.setItem('seen', 'v')
        await whileFailing([here], () => store.setItem('queued', 'v'))
        // In the middle of a write that this one gets only with the next flush.
        around(there, 'setItem', { after: () => there.emitAccountChange(switched) })
        here.setFault('setItem', { ...offline, times: 1 })
        await store.setItem('running', 'v')
        await later(60_000, () => store.flushOutbox())
        expect([here.dump(), lost]).toEqual([{ seen: 'v', queued: 'v', running: 'v' }, []])
      }
  })

  it('and is heeded, right after other ones have reported the same', async () => {
    const { providers: [iCloud, ...others], store } = device(['icloudKV', 'dropbox', 'onedrive'], {
      codec: { encode: v => wait(5).then(() => v), decode: v => v },
    })
    const events: string[] = []
    store.onAccountChange(e => events.push(e.provider))
    for (const p of others) p.emitAccountChange(switched)
    const write = codeOf(store.setItem('k', 'of alice'))
    await wait(2)
    iCloud.emitAccountChange(switched)
    expect([await write, iCloud.dump(), events]).toEqual([ErrorCode.CANCELLED, {}, ['dropbox', 'onedrive', 'icloudKV']])
  })
})

it('getQuota() does not give the numbers of the user before', async () => {
  for (const isReported of [true, false]) {
    const { a, store, signIn } = shared()
    if (!isReported) delete a.onAccountChange
    a.getQuota = () => wait(5).then(() => ({ provider: 'a', usedBytes: 1 }))
    expect(await store.getQuota()).toHaveLength(1)
    const asked = codeOf(store.getQuota())
    await wait(2)
    signIn('bob')
    if (isReported) a.emitAccountChange(switched)
    expect(await asked).toBe(ErrorCode.CANCELLED)
  }
})

it('two switches right after one another are two, and not one that is reported twice', async () => {
  const { a, store, signIn, of } = shared({ codec: { encode: v => wait(5).then(() => v), decode: v => v } })
  await store.setItem('k', 'of alice')
  signIn('bob')
  a.emitAccountChange(switched)
  const write = codeOf(store.setItem('k', 'of bob'))
  signIn('alice')
  a.emitAccountChange(switched)
  expect([await write, of('alice')]).toEqual([ErrorCode.CANCELLED, { k: 'of alice' }])
})

describe('a write queued in an earlier run', () => {
  it('goes to the user who made it, and waits until the provider can say that they are there', async () => {
    const { a, store, open, signIn, of, dropped: lost } = shared()
    await whileFailing([a], () => store.setItem('k', 'of alice'))
    expect(store.pendingWrites()).toMatchObject([{ key: 'k', accountId: 'alice' }])
    store.dispose()
    signIn('alice', false)
    const second = open()
    expect(await second.flushOutbox()).toMatchObject({ drained: 0, remaining: 1 })
    signIn('alice')
    expect(await second.flushOutbox()).toMatchObject({ drained: 1, remaining: 0 })

    await whileFailing([a], () => second.setItem('k', 'later'))
    second.dispose()
    signIn('bob')
    expect(await open().flushOutbox()).toMatchObject({ drained: 0, dropped: [{ ...dropped, entry: { key: 'k' } }] })
    expect([of('alice'), of('bob'), lost.length]).toEqual([{ k: 'of alice' }, {}, 1])
  })

  /** As a version without account ids left it. */
  const unmarked = (): string => JSON.stringify([{
    key: 'k', value: 'queued', provider: 'a', attempts: 0, nextAttemptAt: 0, enqueuedAt: Date.now() - 60_000,
  } satisfies OutboxEntry])

  it('without a name on it goes to the user on record, or to anybody if none is', async () => {
    for (const next of ['alice', 'bob']) {
      const { open, outboxStorage, signIn, of, dropped: lost } = await afterAlice()
      outboxStorage.set('rncs.outbox.v1', unmarked())
      signIn(next)
      const flushed = await open().flushOutbox()
      expect(of(next).k).toBe(next === 'alice' ? 'queued' : undefined)
      expect(flushed.dropped).toMatchObject(next === 'alice' ? [] : [{ ...dropped, entry: { key: 'k' } }])
      expect(lost).toEqual(flushed.dropped)
    }
    const { open, outboxStorage, signIn, of } = shared()
    outboxStorage.set('rncs.outbox.v1', unmarked())
    signIn('bob')
    await open().flushOutbox()
    expect(of('bob')).toEqual({ k: 'queued' })
  })
})

describe('a write queued before the provider has named its user', () => {
  it('is that user\'s as soon as they are named, whoever is on record', async () => {
    for (const next of ['a flush', 'alice']) {
      const { a, open, signIn, of } = await afterAlice()
      // Bob has signed in while the app was closed, and is offline.
      signIn('bob')
      a.getAccountId = () => wait(10).then(() => 'bob')
      const second = open()
      await whileFailing([a], () => second.setItem('note', 'of bob'))
      expect(second.pendingWrites()[0].accountId).toBeUndefined()
      if (next === 'a flush') {
        expect(await second.flushOutbox()).toMatchObject({ drained: 1, dropped: [] })
        expect([of('alice'), of('bob')]).toEqual([{ note: 'of alice' }, { note: 'of bob' }])
        continue
      }
      await wait(15)
      expect(second.pendingWrites()).toMatchObject([{ accountId: 'bob' }])
      second.dispose()
      signIn('alice')
      a.getAccountId = () => Promise.resolve('alice')
      expect(await open().flushOutbox()).toMatchObject({ drained: 0, dropped: [dropped] })
      expect(of('alice')).toEqual({ note: 'of alice' })
    }
  })

  it('is held while nobody is named, when somebody was before', async () => {
    const { a, open, signIn, of } = await afterAlice()
    signIn('bob', false)
    const second = open()
    await whileFailing([a], () => second.setItem('note', 'of bob'))
    expect(await second.flushOutbox()).toMatchObject({ drained: 0, remaining: 1, dropped: [] })
    expect(of('bob')).toEqual({})
    signIn('bob')
    expect(await second.flushOutbox()).toMatchObject({ drained: 1, remaining: 0 })
    expect(of('bob')).toEqual({ note: 'of bob' })
  })

  it('stays with the last one known when that can no longer be asked', async () => {
    const { a, store, signIn, of, dropped: lost } = shared()
    await store.setItem('note', '1')
    signIn('alice', false)
    await whileFailing([a], () => store.setItem('k', 'of alice'))
    signIn('bob')
    await store.flushOutbox()
    expect([of('bob'), lost]).toMatchObject([{}, [dropped]])
  })

  it('is nobody\'s where a switch is not reported and another user is there afterwards', async () => {
    const { a, open, signIn, of } = await afterAlice()
    delete a.onAccountChange
    signIn('alice', false)
    const second = open()
    await whileFailing([a], () => second.setItem('draft', 'of alice'))
    signIn('bob')
    expect(await second.flushOutbox()).toMatchObject({ drained: 0, dropped: [dropped] })
    expect(of('bob')).toEqual({})
  })

  it('is asked for by itself there, also while the one before is still being asked for', async () => {
    const { a, store, written } = shared()
    delete a.onAccountChange
    let who = 'alice'
    a.getAccountId = () => {
      const now = who
      return wait(10).then(() => now)
    }
    around(a, 'setItem', { before: () => wait(20) })
    await whileFailing([a], async () => {
      const first = store.setItem('x', 'v')
      await wait(3)
      who = 'bob'
      await Promise.all([first, store.setItem('y', 'v')])
    })
    expect(JSON.parse(written())).toMatchObject([{ key: 'x', accountId: 'alice' }, { key: 'y', accountId: 'bob' }])
  })

  it('is not for whoever is named after a restart, when a new user had been reported', async () => {
    const { a, store, open, signIn, of } = shared()
    await store.setItem('note', 'of alice')
    signIn('bob', false)
    a.emitAccountChange(switched)
    await whileFailing([a], () => store.setItem('note', 'of bob'))
    store.dispose()
    signIn('alice')
    expect(await open().flushOutbox()).toMatchObject({ drained: 0, dropped: [dropped] })
    expect(of('alice')).toEqual({ note: 'of alice' })
  })

  it('and that report does not take another provider\'s user off the record', async () => {
    const { providers: [a, b], store, open } = device(['a', 'b'], { writeMode: 'mirror' })
    delete b.onAccountChange
    b.setAccountId('personal')
    await store.setItem('k', 'v')
    a.emitAccountChange(switched)
    b.setAccountId(null)
    await whileFailing([b], () => store.setItem('k', 'later'))
    store.dispose()
    // Changed while the app was closed, which nothing reports.
    b.setAccountId('work')
    expect(await open().flushOutbox()).toMatchObject({ drained: 0, dropped: [dropped] })
    expect(b.dump()).toEqual({ k: 'v' })
  })
})

it('a sign-out drops what is queued in nobody\'s name, if the provider can name users', async () => {
  const cases = { 'names nobody': true, 'names alice': false, 'cannot name anybody': false }
  await each(cases, async (isDropped, name) => {
    const { a, store, dropped: lost } = shared()
    if (name === 'names nobody') a.setAccountId(null)
    if (name === 'cannot name anybody') delete a.getAccountId
    await whileFailing([a], () => store.setItem('k', 'v'))
    a.emitAccountChange({ status: 'noAccount', identityChanged: false })
    expect(lost).toMatchObject(isDropped ? [dropped] : [])
    a.emitAccountChange({ status: 'available', identityChanged: false })
    await store.flushOutbox()
    expect(a.dump()).toEqual(isDropped ? {} : { k: 'v' })
  })
})

it('a flush stops when another user turns up between two batches', async () => {
  for (const isReported of [true, false]) {
    const { a, store, dropped: lost } = shared()
    await whileFailing([a], () => store.multiSet(Array.from({ length: 250 }, (_, i) => [`k${i}`, 'v'])))
    around(a, 'multiSet', { after: () => {
      a.setAccountId('bob')
      if (isReported) a.emitAccountChange(switched)
    } })
    expect(await store.flushOutbox()).toMatchObject({ drained: 100, remaining: 0 })
    expect(Object.keys(a.dump())).toHaveLength(100)
    // What is under way when the report comes may or may not arrive, so it counts as lost.
    expect(lost.map(d => d.reason)).toEqual(Array(isReported ? 250 : 150).fill('accountChanged'))
  }
})

it('a provider that cannot name its user as it should stays usable', async () => {
  await each<() => Promise<string>>({
    'throws': () => {
      throw new Error('no idea')
    },
    'rejects': () => Promise.reject(new Error('no idea')),
    'answers without a promise': () => 'alice' as unknown as Promise<string>,
  }, async (getAccountId) => {
    const { a, store, dropped: lost } = shared()
    a.getAccountId = getAccountId
    await store.setItem('k', '1')
    await whileFailing([a], () => store.setItem('k', '2'))
    expect(await store.flushOutbox()).toMatchObject({ drained: 1, remaining: 0 })
    expect([await store.getItem('k'), await store.getAllKeys(), lost]).toEqual(['2', ['k'], []])
  })
})
