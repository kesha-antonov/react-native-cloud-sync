import { ErrorCode } from '../errors'
import { createCloudKitProvider } from '../providers/cloudKit'
import { createGoogleDriveProvider } from '../providers/googleDrive'
import { createMemoryProvider } from '../providers/memory'
import { createCloudStore, type OutboxStorage } from '../store'
import type { AccountChangeEvent, CloudProvider, CloudStoreOptions, DroppedWrite } from '../types'
import { around, codeOf, later, offline } from './device'
import { disk, each, fakeCloudKits, fakeDrives, onOwnClock, wait } from './fakes'

/**
 * Google Drive and CloudKit over REST say nothing when another user signs in:
 * the app just hands over another token. Whatever the store had begun by then
 * belongs to the user before and must not end in the next one's storage.
 */

onOwnClock()

const OWNERS = { a1: 'alice', a2: 'alice', b1: 'bob' }
const TWO = ['alice', 'bob']
const { CANCELLED } = ErrorCode
const lost = { reason: 'accountChanged' }
const slowly = { encode: (v: string) => wait(10).then(() => v), decode: (v: string) => v }

type Options = Partial<CloudStoreOptions> & { others?: CloudProvider[]; outboxStorage?: OutboxStorage }

/** A store over a provider whose user the app can change, maybe with other providers after it. */
function storeOver(provider: CloudProvider, { others = [], ...options }: Options) {
  const dropped: DroppedWrite[] = []
  const store = createCloudStore({
    providers: [provider, ...others].map(p => p.name),
    onDropped: d => dropped.push(d),
    outboxStorage: disk(),
    ...options,
  })
  for (const p of [provider, ...others]) store.registerProvider(p)
  const events: AccountChangeEvent[] = []
  return { provider, store, dropped, events, listen: () => store.onAccountChange(e => events.push(e)) }
}

function overDrive(options: Options = {}) {
  const drives = fakeDrives(OWNERS)
  const app = { token: 'a1' }
  const provider = createGoogleDriveProvider({ getAccessToken: () => app.token, fetchImpl: drives.fetchImpl })
  return { ...drives, app, ...storeOver(provider, options) }
}

function overCloudKit(options: Options = {}) {
  const kits = fakeCloudKits(OWNERS)
  const app = { token: 'a1' }
  const provider = createCloudKitProvider({
    containerIdentifier: 'iCloud.test', apiToken: 'api', environment: 'development',
    getAuthToken: () => app.token, fetchImpl: kits.fetchImpl,
  })
  return { ...kits, app, ...storeOver(provider, options) }
}

describe('a write stays with the user who was there when it was made', () => {
  it('while it waits for the write before it, or for the codec', async () => {
    const waiting = overDrive()
    await waiting.store.getItem('anything')
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    waiting.state.before = call => (call === 'POST files' ? held : undefined)
    const writes = ['one', 'two'].map(v => codeOf(waiting.store.setItem('k', v)))
    await wait(5)
    waiting.app.token = 'b1'
    release()
    expect(await Promise.all(writes)).toEqual(['done', CANCELLED])
    expect(TWO.map(waiting.valuesOf)).toEqual([{ k: 'one' }, {}])

    // The same user goes on with the next token. It may be the first call the app makes.
    for (const isFirst of [false, true])
      for (const [token, outcome, stored] of [['b1', CANCELLED, {}], ['a2', 'done', { k: 'v' }]] as const) {
        const { store, app, valuesOf } = overDrive({ codec: slowly })
        if (!isFirst) await store.getItem('anything')
        const write = codeOf(store.setItem('k', 'v'))
        app.token = token
        expect([await write, ...TWO.map(valuesOf)]).toEqual([outcome, stored, {}])
      }

    // Nor is it for whoever is there once a provider that has no room for it has said that it is available.
    const small = createMemoryProvider({ name: 'icloudKV' })
    around(small, 'isAvailable', { before: () => wait(5) })
    const { store, app, valuesOf } = overDrive({
      others: [small], providers: ['icloudKV', 'googleDrive'], tiering: { kvMaxBytes: 1, recordMaxBytes: 1 },
    })
    const write = codeOf(store.setItem('k', 'large'))
    app.token = 'b1'
    expect([await write, ...TWO.map(valuesOf)]).toEqual([CANCELLED, {}, {}])
  })

  it('also over CloudKit, where it is kept while nobody can say who is there now', async () => {
    for (const isFirst of [false, true]) {
      const { store, app, valuesOf } = overCloudKit({ codec: slowly })
      if (!isFirst) await store.getItem('anything')
      const write = codeOf(store.setItem('k', 'v'))
      app.token = 'b1'
      expect([await write, store.pendingWrites(), valuesOf('bob')]).toEqual([CANCELLED, [], {}])
    }

    const busy = overCloudKit({ codec: slowly })
    await busy.store.getItem('anything')
    const kept = busy.store.setItem('k', 'v')
    busy.app.token = 'b1'
    busy.state.namesNobody = true
    await kept
    expect(busy.store.pendingWrites()).toMatchObject([{ key: 'k', accountId: 'alice' }])
    busy.state.namesNobody = false
    await busy.store.flushOutbox()
    expect([busy.valuesOf('bob'), busy.dropped]).toMatchObject([{}, [lost]])

    // It has expired by the time anybody asks, or CloudKit is too busy then to say whose it is.
    for (const token of ['x1', 'a1']) {
      const { store, app, state, valuesOf } = overCloudKit({ codec: slowly })
      app.token = token
      state.namesNobody = token === 'a1'
      const write = codeOf(store.setItem('k', 'v'))
      app.token = 'b1'
      expect([await write, store.pendingWrites()]).toEqual([ErrorCode.ACCOUNT_UNDETERMINED, []])
      state.namesNobody = false
      await store.flushOutbox()
      expect(valuesOf('bob')).toEqual({})
    }
  })

  it('and those that two users make in one turn go each to their own', async () => {
    for (const { store, app, valuesOf } of [overDrive(), overCloudKit()]) {
      await store.getItem('anything')
      const writes = [store.setItem('x', 'alice 1'), store.setItem('y', 'alice 2')]
      app.token = 'b1'
      writes.push(store.setItem('x', 'bob 1'), store.setItem('z', 'bob 2'))
      const results = await Promise.allSettled(writes)
      // Bob's `x` waits for Alice's. Neither may take the other's place.
      expect(valuesOf('bob')).toEqual({ x: 'bob 1', z: 'bob 2' })
      expect({ x: 'alice 1', y: 'alice 2' }).toMatchObject(valuesOf('alice'))
      expect(results.slice(2).map(r => r.status)).toEqual(['fulfilled', 'fulfilled'])
    }
  })
})

it('a sign-out counts from the next call on, however shortly before the provider was found to be there', async () => {
  for (const over of [overDrive, overCloudKit]) {
    const next = createMemoryProvider({ name: 'next' })
    const { store, app, valuesOf } = over({ others: [next] })
    await store.setItem('k', 'first')
    app.token = ''
    await store.setItem('k', 'second')
    expect(await store.getItem('k')).toBe('second')
    // Nor does it help that somebody was still there when another call began to ask.
    app.token = 'a1'
    const read = store.getItem('k')
    app.token = ''
    await Promise.all([read, store.setItem('l', 'third')])
    expect([valuesOf('alice'), next.dump()]).toEqual([{ k: 'first' }, { k: 'second', l: 'third' }])
  }
})

describe('an operation of several steps stays with one user', () => {
  it('and gives, or removes, nothing of the next one', async () => {
    type Setup = ReturnType<typeof overDrive>
    await each<({ store }: Setup) => Promise<unknown>>({
      'clear()': ({ store }) => store.clear(),
      'getAllItems()': ({ store }) => store.getAllItems(),
    }, async (act) => {
      const setup = overDrive()
      for (const user of TWO) for (const key of ['x', 'y']) setup.seed(user, key, user)
      setup.state.before = () => {
        setup.app.token = 'b1'
      }
      expect(await codeOf(act(setup))).toBe(CANCELLED)
      expect(setup.valuesOf('bob')).toEqual({ x: 'bob', y: 'bob' })
    })
  })

  it('and writes nothing into their account', async () => {
    const other = createMemoryProvider({ name: 'other', initial: { k0: 'v', k1: 'v', k2: 'v', k3: 'v', k4: 'v' } })
    const migrating = overDrive({ others: [other] })
    migrating.state.before = (call) => {
      if (call === 'POST files') migrating.app.token = 'b1'
    }
    const { copied, failed } = await migrating.store.migrate({ from: 'other', to: 'googleDrive' })
    expect([...copied, ...failed.map(f => f.key)].sort()).toEqual(Object.keys(other.dump()))
    expect(failed.length).toBeGreaterThan(0)
    expect(migrating.valuesOf('bob')).toEqual({})

    // A repair after a read, with a copy that Drive does not have yet.
    const repairing = overDrive({
      others: [other], resolve: copies => copies.find(c => c.provider === 'other')?.value ?? null,
    })
    for (const user of TWO) repairing.seed(user, 'k0', user)
    await repairing.store.getAllKeys()
    repairing.state.before = (call) => {
      if (call.startsWith('GET alice-')) repairing.app.token = 'b1'
    }
    expect(await repairing.store.getItem('k0')).toBe('v')
    await wait(10)
    expect(repairing.valuesOf('bob')).toEqual({ k0: 'bob' })
  })
})

describe('a write that waits in the queue', () => {
  /** Alice has saved something. Then a write is made without a network, with this token. */
  async function queued(token: string) {
    const all = overDrive()
    await all.store.setItem('before', '1')
    all.app.token = token
    all.state.offline = true
    await all.store.setItem('k', 'v')
    all.state.offline = false
    return all
  }

  it('goes to the user it was made for only, who can often be told no sooner than when it is sent', async () => {
    const [none, some] = [{ before: '1' }, { before: '1', k: 'v' }]
    await each<[made: string, sent: string, alice: object, bob: object]>({
      'bob, who is still there': ['b1', 'b1', none, { k: 'v' }],
      'bob, but alice is back': ['b1', 'a1', none, {}],
      'alice, and bob is there now': ['a1', 'b1', none, {}],
      // A token nobody will ever know, for it has expired by the time there is a network.
      'nobody knows, and another user is there': ['x1', 'b1', none, {}],
      'nobody knows, and nobody else was there': ['x1', 'a2', some, {}],
    }, async ([made, sent, alice, bob]) => {
      const { store, app, valuesOf, dropped } = await queued(made)
      app.token = sent
      const isSent = 'k' in { ...alice, ...bob }
      expect(await store.flushOutbox()).toMatchObject({ drained: isSent ? 1 : 0, remaining: 0 })
      expect(TWO.map(valuesOf)).toEqual([alice, bob])
      expect(dropped).toMatchObject(isSent ? [] : [{ ...lost, entry: { key: 'k' } }])
    })
  })

  it('is neither shown to the next user, nor named or taken out by what they do', async () => {
    const { store, app, valuesOf } = await queued('a1')
    app.token = 'b1'
    expect(await store.clear()).toEqual({ removed: [] })
    expect([store.pendingWrites(), store.discardPendingWrites()]).toEqual([[], 0])
    app.token = 'a2'
    await store.flushOutbox()
    expect(valuesOf('alice')).toEqual({ before: '1', k: 'v' })

    // What waits for another provider is, where only Drive has changed hands.
    const kv = createMemoryProvider({ name: 'icloudKV', accountId: 'alice there' })
    const both = overDrive({ others: [kv], writeMode: 'mirror' })
    await both.store.setItem('before', '1')
    kv.setFault('setItem', offline)
    await both.store.setItem('k', 'v')
    both.app.token = 'b1'
    both.seed('bob', 'other', 'of bob')
    expect(await both.store.getItem('other')).toBe('of bob')
    expect(both.store.pendingWrites()).toMatchObject([{ provider: 'icloudKV', key: 'k' }])
  })

  it('stays when another user signs in between the check and the request', async () => {
    const { store, app, state, valuesOf, dropped } = await queued('a1')
    state.before = (call) => {
      if (call === 'GET files') app.token = 'b1'
    }
    expect(await store.flushOutbox()).toMatchObject({ drained: 0, remaining: 1, dropped: [] })
    // The next flush asks first who is there.
    state.before = null
    await later(60_000, () => store.flushOutbox())
    expect([valuesOf('bob'), dropped]).toMatchObject([{}, [lost]])
  })

  it('is not the next user\'s, who is named while its request is still running', async () => {
    const { store, app, state, valuesOf, dropped } = overDrive()
    await store.setItem('before', '1')
    app.token = 'a2'
    let fail!: () => void
    const held = new Promise<void>((_, reject) => {
      fail = () => reject(new TypeError('Network request failed'))
    })
    state.before = (call, token) => {
      if (token === 'a2' && call === 'GET about') throw new TypeError('Network request failed')
      return token === 'a2' ? held : undefined
    }
    const write = store.setItem('k', 'v')
    await wait(5)
    app.token = 'b1'
    await store.setItem('other', 'of bob')
    fail()
    await write
    // It waits as long as Drive cannot be asked whose it is.
    expect(await store.flushOutbox()).toMatchObject({ remaining: 1, dropped: [] })
    state.before = null
    await store.flushOutbox()
    expect(valuesOf('bob')).toEqual({ other: 'of bob' })
    expect(dropped).toMatchObject([{ ...lost, entry: { key: 'k', accountId: 'alice' } }])

    // Nor is a removal, for which nobody was signed in at first.
    const kv = createMemoryProvider({ name: 'icloudKV', initial: { k: 'v' } })
    const second = overDrive({ others: [kv], availabilityTtlMs: 0 })
    second.seed('bob', 'k', 'of bob')
    await second.store.setItem('before', '1')
    second.app.token = ''
    around(kv, 'removeItem', { before: () => {
      second.app.token = 'b1'
      return second.store.setItem('other', 'of bob')
    } })
    await second.store.removeItem('k')
    await second.store.flushOutbox()
    expect([second.valuesOf('bob'), second.store.pendingWrites()]).toEqual([{ k: 'of bob', other: 'of bob' }, []])
  })

  it('is kept when another provider reports a switch, and still goes to its own user', async () => {
    for (const token of ['a1', 'b1']) {
      const other = createMemoryProvider({ name: 'other' })
      const { store, app, state, valuesOf, dropped } = overDrive({ others: [other], writeMode: 'mirror' })
      await store.getItem('anything')
      state.offline = true
      other.setFault('setItem', offline)
      await store.setItem('k', 'v')
      other.emitAccountChange({ status: 'available', identityChanged: true })
      expect(dropped).toMatchObject([{ ...lost, entry: { provider: 'other' } }])
      expect(store.pendingWrites()).toMatchObject([{ provider: 'googleDrive', accountId: 'alice' }])
      state.offline = false
      app.token = token
      await store.flushOutbox()
      expect(TWO.map(valuesOf)).toEqual([token === 'a1' ? { k: 'v' } : {}, {}])
      expect(dropped).toHaveLength(token === 'a1' ? 1 : 2)
    }
  })

  it('does not remove an older copy from an account that is somebody else\'s by now', async () => {
    for (const isRestarted of [false, true]) {
      const small = overCloudKit()
      small.seed('bob', 'k', 'of bob')
      const options: Options = {
        others: [small.provider], writeMode: 'mirror', availabilityTtlMs: 0,
        tiering: { kvMaxBytes: 5, recordMaxBytes: 5 }, outboxStorage: disk(),
      }
      const { store, state, valuesOf, provider } = overDrive(options)
      await store.setItem('k', 'small')
      expect(small.valuesOf('alice')).toEqual({ k: 'small' })
      // Too large for CloudKit, and Drive is out of reach.
      state.offline = true
      await store.setItem('k', 'a large value')
      state.offline = false
      // Another Apple ID, with the same Google account.
      small.app.token = 'b1'
      await store.getItem('anything')
      await wait(5)
      if (isRestarted) store.dispose()
      await (isRestarted ? storeOver(provider, options).store : store).flushOutbox()
      expect([valuesOf('alice'), small.valuesOf('bob')]).toEqual([{ k: 'a large value' }, { k: 'of bob' }])
    }
  })

  it('removes the older copy only where it was the same user who has just cleared everything', async () => {
    const all = { alice: { k: 'of alice' }, bob: { k: 'of bob' } }
    type Case = [token: string, namesNobody: boolean | 'by now', outcome: string, left: Record<string, object>]
    await each<Case>({
      'the same user': ['a1', false, 'done', { ...all, alice: {} }],
      'the same user, with the next token': ['a2', false, 'done', { ...all, alice: {} }],
      'the same user, while Drive names nobody': ['a1', true, 'done', { ...all, alice: {} }],
      // What Bob has saved is no reason to leave the key of Alice where it was to go.
      'another user': ['b1', false, CANCELLED, all],
      'another user, while Drive names nobody': ['b1', true, 'done', all],
      'somebody whom Drive does not name any more': ['a2', 'by now', 'done', all],
    }, async ([token, namesNobody, outcome, left]) => {
      const { store, app, state, valuesOf, seed } = overDrive()
      for (const person of TWO) seed(person, 'k', `of ${person}`)
      state.namesNobody = namesNobody === true
      let release!: () => void
      const listing = new Promise<void>((resolve) => {
        release = resolve
      })
      state.before = call => (call === 'GET files' && app.token === 'a1' ? listing : undefined)
      const cleared = codeOf(store.clear())
      await wait(5)
      state.before = null
      state.namesNobody = namesNobody !== false
      app.token = token
      state.answer = (call, through) =>
        (call.startsWith('GET') ? through() : Promise.reject(new TypeError('Network request failed')))
      await store.setItem('k', 'new')
      expect(store.pendingWrites()).toMatchObject([{ key: 'k', value: 'new' }])
      release()
      expect(await cleared).toBe(outcome)
      // Later there is no room for the new value, and it is given up.
      state.answer = null
      state.namesNobody = false
      state.full = true
      for (const ms of [5000, 10_000]) await later(ms, () => store.flushOutbox())
      expect([store.pendingWrites(), ...TWO.map(valuesOf)]).toEqual([[], left.alice, left.bob])
    })
  })

  it('has the older copy removed, and not read, where its user has only just come back', async () => {
    const drive = overDrive()
    const { store, app, valuesOf } = overCloudKit({
      others: [drive.provider], writeMode: 'mirror', availabilityTtlMs: 0,
      tiering: { kvMaxBytes: 5, recordMaxBytes: 5 },
    })
    const signIn = async (cloudKit: string, google: string): Promise<void> => {
      app.token = cloudKit
      drive.app.token = google
      await codeOf(store.getItem('anything'))
      await wait(5)
    }
    await signIn('b1', 'b1')
    await store.setItem('k', 'small')
    await signIn('a1', 'a1')
    // Alice is the last one CloudKit has seen.
    await signIn('', 'b1')
    drive.state.offline = true
    await store.setItem('k', 'a large value')
    await signIn('b1', 'b1')
    expect(await store.getItem('k')).toBe('a large value')
    drive.state.offline = false
    await store.flushOutbox()
    expect([valuesOf('bob'), drive.valuesOf('bob')]).toEqual([{}, { k: 'a large value' }])
  })
})

describe('the app is told of another user', () => {
  it('once, by whatever finds it out, and the caches of the provider go', async () => {
    type Setup = ReturnType<typeof overDrive>
    const other = createMemoryProvider({ name: 'other' })
    await each<[Options, (setup: Setup) => Promise<unknown>]>({
      'a read': [{}, ({ store }) => store.getItem('k')],
      'a read, without an outbox': [{ outbox: false }, ({ store }) => store.getItem('k')],
      'a flush with nothing to send': [{}, ({ store }) => store.flushOutbox()],
      'a read after another provider had news of its own': [{ others: [other] }, ({ store }) => {
        other.emitAccountChange({ status: 'available', identityChanged: true })
        return store.getItem('k')
      }],
    }, async ([options, act]) => {
      const setup = overDrive(options)
      const { app, store, provider, events } = setup
      const clearCaches = jest.spyOn(provider, 'clearCaches')
      setup.listen()
      // The same user with the next token is no news.
      for (const token of ['a1', 'a1', 'a2']) {
        app.token = token
        await store.getItem('k')
        await wait(5)
      }
      expect(events).toEqual([])
      app.token = 'b1'
      await act(setup)
      await act(setup)
      await wait(5)
      expect(events.filter(e => e.provider === 'googleDrive'))
        .toEqual([{ provider: 'googleDrive', status: 'available', identityChanged: true }])
      expect(clearCaches).toHaveBeenCalled()
      store.dispose()
    })
  })

  it('at once when they turn up during an operation, which is called off', async () => {
    const { app, state, seed, store, events, listen } = overDrive()
    listen()
    seed('alice', 'k', 'v')
    await store.getItem('other')
    state.before = () => {
      app.token = 'b1'
    }
    expect(await codeOf(store.removeItem('k'))).toBe(CANCELLED)
    await wait(5)
    expect(events).toMatchObject([{ identityChanged: true }])
  })

  it('and Drive is not asked for it without need, nor twice for one write', async () => {
    const { store, app, state, calls } = overDrive({ codec: slowly })
    await store.getItem('k')
    await wait(5)
    // Nobody listens, and nothing is queued.
    app.token = 'b1'
    calls.splice(0)
    await store.flushOutbox()
    expect(calls).toEqual([])
    state.offline = true
    await store.setItem('k', 'v')
    await wait(5)
    expect(calls.map(({ call }) => call).sort()).toEqual(['GET about', 'GET files'])
  })

  it('and not by a late answer about the user before, or a late question', async () => {
    const drives = fakeDrives(OWNERS)
    const app = { user: 'alice' }
    const answers: Record<string, Promise<void>> = {}
    // An app whose own lookup is slow for the first user.
    const provider = createGoogleDriveProvider({
      getAccessToken: () => (app.user === 'alice' ? 'a1' : 'b1'),
      getAccountId: () => {
        const { user } = app
        return (answers[user] ??= wait(user === 'alice' ? 20 : 1)).then(() => user)
      },
      fetchImpl: drives.fetchImpl,
    })
    const slow = storeOver(provider, { availabilityTtlMs: 0 })
    slow.listen()
    await slow.store.setItem('x', 'of alice')
    app.user = 'bob'
    await slow.store.setItem('y', 'of bob')
    await wait(30)
    // Bob was named first, Alice after him. She is not who is there.
    drives.state.offline = true
    await slow.store.setItem('z', 'of bob')
    expect(slow.store.pendingWrites()).toMatchObject([{ key: 'z', accountId: 'bob' }])
    expect(slow.events).toEqual([])

    const { app: signedIn, store, state, events, listen } = overDrive({ availabilityTtlMs: 0 })
    listen()
    await store.getItem('k')
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    state.before = call => (call === 'POST files' ? held : undefined)
    // The second one waits for its turn, and then asks whose it is.
    const writes = [codeOf(store.setItem('k', 'one')), codeOf(store.setItem('k', 'two'))]
    await wait(5)
    signedIn.token = 'b1'
    await store.getItem('k')
    await wait(5)
    expect(events).toHaveLength(1)
    release()
    expect(await Promise.all(writes)).toEqual(['done', CANCELLED])
    await store.getItem('k')
    await wait(5)
    expect(events).toHaveLength(1)
    store.dispose()
  })
})

it('a provider that the app has put methods of its own into is used as it is', async () => {
  const reversed = (v: string): string => [...v].reverse().join('')
  const setItem = (p: CloudProvider) => (k: string, v: string) => p.setItem(k, reversed(v))
  await each<(p: CloudProvider) => CloudProvider>({
    'a copy with another setItem': p => ({ ...p, setItem: setItem(p) }),
    'the provider itself with another setItem': p => Object.assign(p, { setItem: setItem({ ...p }) }),
    'an object that inherits from it': p => Object.assign(Object.create(p) as CloudProvider, { setItem: setItem(p) }),
    'a copy with every method bound': p => ({
      ...Object.fromEntries(Object.entries(p).map(([name, value]: [string, unknown]) =>
        [name, typeof value === 'function' ? value.bind(p) as unknown : value])) as unknown as CloudProvider,
      setItem: setItem(p),
    }),
  }, async (wrap) => {
    for (const { provider, valuesOf } of [overDrive(), overCloudKit()]) {
      const { store } = storeOver(wrap(provider), {})
      await store.setItem('first', 'abc')
      await store.setItem('second', 'abc')
      expect(valuesOf('alice')).toEqual({ first: 'cba', second: 'cba' })
    }
  })
})
