import { ErrorCode } from '../errors'
import { createMemoryProvider } from '../providers/memory'
import { createCloudStore } from '../store'
import type { CloudStoreOptions, RemoteChangeEvent, Unsubscribe } from '../types'
import { around, codeOf, device, expired, later, offline, whileFailing } from './device'
import { each, onOwnClock, wait } from './fakes'

/** What a store does with its providers while the app is used by one user, and nothing much goes wrong. */

onOwnClock()

const modes = { failover: 'failover', mirror: 'mirror' } as const

describe('reading and writing', () => {
  it('failover writes to the first provider that is there, and reads take the first copy they find', async () => {
    const { providers: [a, b], store, stored } = device()
    await store.setItem('k', 'v')
    await store.multiSet([['x', '1'], ['y', '2']])
    expect(stored()).toEqual([{ k: 'v', x: '1', y: '2' }, {}])

    a.setAvailable(false)
    await store.setItem('z', '3')
    expect(b.dump()).toEqual({ z: '3' })
    expect(await store.getItem('z')).toBe('3')
    a.setAvailable(true)
    b.seed({ z: '3', x: 'older' })
    expect([await store.getItem('x'), await store.getItem('z'), await store.getItem('gone')]).toEqual(['1', '3', null])
    // One answer for each key, in the order asked.
    expect(await store.multiGet(['z', 'gone', 'x', 'z']))
      .toEqual([['z', '3'], ['gone', null], ['x', '1'], ['z', '3']])
    expect((await store.getAllKeys()).sort()).toEqual(['k', 'x', 'y', 'z'])
    expect(await store.getAllItems()).toEqual({ k: 'v', x: '1', y: '2', z: '3' })
  })

  it('mirror writes to all of them, and a removal reaches all of them in either mode', async () => {
    await each(modes, async (writeMode) => {
      const { providers, store, stored } = device(['a', 'b'], { writeMode })
      await store.setItem('k', 'v')
      await store.multiSet([['x', '1'], ['y', '2']])
      const all = { k: 'v', x: '1', y: '2' }
      expect(stored()).toEqual([all, writeMode === 'mirror' ? all : {}])

      for (const p of providers) p.seed({ ...all, z: '3' })
      await store.removeItem('k')
      await store.multiRemove(['x', 'y'])
      expect(stored()).toEqual([{ z: '3' }, { z: '3' }])
      expect(await store.clear()).toEqual({ removed: ['z'] })
      expect(stored()).toEqual([{}, {}])
      expect(await store.getAllItems()).toEqual({})
    })
  })

  it('sends a batch in one request, with the last value of a key that is in it twice', async () => {
    const { providers: [a], store } = device(['a'])
    const sent = jest.spyOn(a, 'multiSet')
    await store.multiSet([['k', '1'], ['other', 'x'], ['k', '2']])
    expect(sent.mock.calls).toEqual([[[['k', '2'], ['other', 'x']]]])
    await store.multiGet(['k', 'other', 'k'])
    await store.multiRemove(['k', 'other', 'k'])
    expect(a.calls).toMatchObject({ setItem: 1, getItem: 1, removeItem: 1 })
  })

  it('goes key by key where a provider has no batches', async () => {
    const { providers: [a], store, stored } = device(['a'])
    store.registerProvider({ ...a, multiGet: undefined, multiSet: undefined, multiRemove: undefined })
    await store.multiSet([['x', '1'], ['y', '2'], ['z', '3']])
    expect(await store.multiGet(['x', 'z', 'gone'])).toEqual([['x', '1'], ['z', '3'], ['gone', null]])
    await store.multiRemove(['x', 'y'])
    expect(stored()).toEqual([{ z: '3' }])
    expect(a.calls).toMatchObject({ setItem: 3, getItem: 3, removeItem: 2 })
  })

  it('with nobody signed in, every call rejects: null would say that there is no such key', async () => {
    await each<Partial<CloudStoreOptions>>({
      'failover': {}, 'mirror': { writeMode: 'mirror' }, 'a resolver': { resolve: () => null },
    }, async (options) => {
      const { providers: [a, b], store, stored } = device(['a', 'b'], options)
      for (const p of [a, b]) p.seed({ k: 'v' })
      a.setAvailable(false)
      b.isAvailable = () => Promise.reject(new Error('no idea'))
      const calls = {
        getItem: () => store.getItem('k'), multiGet: () => store.multiGet(['k']),
        getAllKeys: () => store.getAllKeys(), getAllItems: () => store.getAllItems(),
        setItem: () => store.setItem('k', 'new'), multiSet: () => store.multiSet([['k', 'new']]),
        removeItem: () => store.removeItem('k'), multiRemove: () => store.multiRemove(['k']),
        clear: () => store.clear(),
      }
      for (const [name, call] of Object.entries(calls))
        expect([name, await codeOf(call())]).toEqual([name, ErrorCode.NOT_SIGNED_IN])
      expect(stored()).toEqual([{ k: 'v' }, { k: 'v' }])
      expect(store.pendingWrites()).toEqual([])
      // Nothing to ask anybody for.
      expect(await store.multiGet([])).toEqual([])
      await store.multiSet([])
      await store.multiRemove([])
    })
  })

  it('refuses a key that one of the providers cannot have, before it sends anything', async () => {
    const { providers: [a], store } = device(['cloudKit'])
    for (const call of [
      () => store.getItem('bad/key'), () => store.multiGet(['ok', 'bad/key']),
      () => store.setItem('bad/key', 'v'), () => store.multiSet([['ok', 'v'], ['bad/key', 'v']]),
      () => store.removeItem('bad/key'), () => store.multiRemove(['ok', 'bad/key']),
    ]) expect(await codeOf(call())).toBe(ErrorCode.INVALID_KEY)
    expect(a.calls).toMatchObject({ getItem: 0, setItem: 0, removeItem: 0 })
  })

  it('takes every key as it is when told to', async () => {
    const { store, stored } = device(['cloudKit'], { validateKeys: false })
    await store.setItem('one/key', '1')
    await store.multiSet([['two/keys', '2'], ['x', '3']])
    expect(await store.getItem('one/key')).toBe('1')
    expect(await store.multiGet(['one/key', 'two/keys'])).toEqual([['one/key', '1'], ['two/keys', '2']])
    await store.removeItem('one/key')
    expect(stored()).toEqual([{ 'two/keys': '2', 'x': '3' }])
    await store.multiRemove(['two/keys', 'x'])
    expect(stored()).toEqual([{}])
  })

  it('refuses a value that is not a string, and leaves alone what is stored', async () => {
    await each(modes, async (writeMode) => {
      const { providers, store, stored } = device(['a', 'b'], { writeMode })
      for (const p of providers) p.seed({ k: 'precious' })
      // What JSON.stringify makes of undefined.
      await expect(store.setItem('k', JSON.stringify(undefined))).rejects.toMatchObject({
        code: ErrorCode.INVALID_KEY,
        message: expect.stringContaining('The value for "k" must be a string, not undefined') as string,
      })
      for (const value of [undefined, null, 5, {}] as unknown as string[]) {
        expect(await codeOf(store.setItem('k', value))).toBe(ErrorCode.INVALID_KEY)
        expect(await codeOf(store.multiSet([['l', 'v'], ['k', value]]))).toBe(ErrorCode.INVALID_KEY)
      }
      expect(stored()).toEqual([{ k: 'precious' }, { k: 'precious' }])
      expect(store.pendingWrites()).toEqual([])
    })
  })

  it('goes on where a provider of the app cannot tell of changes, and says so', async () => {
    const { providers: [a], open, errors } = device(['a'])
    const fail = (): never => {
      throw new TypeError('no native module')
    }
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    const store = open(['a', 'b'])
    store.registerProvider({ ...createMemoryProvider({ name: 'b' }), onAccountChange: fail, onRemoteChange: fail })
    const heard = jest.fn()
    store.onRemoteChange(heard)
    store.onAccountChange(heard)
    await store.setItem('k', 'v')
    expect(await store.getItem('k')).toBe('v')
    a.emitRemoteChange({ keys: ['k'] })
    a.emitAccountChange({ status: 'available', identityChanged: true })
    expect(heard).toHaveBeenCalledTimes(2)
    const why = { code: ErrorCode.UNKNOWN, message: 'no native module', provider: 'b' }
    expect(errors).toMatchObject([why, why])

    // Nor can it keep the store from being let go. An event emitter of React Native gives such an object.
    const removed = jest.fn()
    a.onRemoteChange = () => ({ remove: removed }) as unknown as Unsubscribe
    const other = open()
    other.onRemoteChange(heard)
    other.dispose()
    expect(log).toHaveBeenCalledTimes(1)
    log.mockRestore()

    a.forCurrentAccount = fail
    await expect(other.getItem('k')).rejects.toMatchObject({ ...why, provider: 'a' })

    // Who is signed in is asked for then, as with a provider that has no such events.
    const { providers: [c], store: next, dropped } = device(['c'])
    c.onAccountChange = fail
    for (const accountId of ['alice', 'bob']) {
      c.setAccountId(accountId)
      await next.getItem('k')
      await whileFailing([c], () => next.setItem(accountId, 'v'))
    }
    await next.flushOutbox()
    expect(c.dump()).toEqual({ bob: 'v' })
    expect(dropped).toMatchObject([{ reason: 'accountChanged', entry: { key: 'alice' } }])
  })

  it('says which provider nobody has registered', async () => {
    const { store } = device([], { providers: ['mine'] })
    await expect(store.getItem('k')).rejects.toMatchObject({
      code: ErrorCode.CONTAINER_MISCONFIGURED, message: expect.stringContaining('\'mine\'') as string,
    })
  })
})

describe('listings', () => {
  it('a provider that cannot list does not hide the others, but clear() does not call that done', async () => {
    const { providers: [a, b], store, stored, errors } = device()
    a.seed({ x: '1' })
    b.seed({ y: '1' })
    b.setFault('getAllKeys', { code: ErrorCode.UNKNOWN })
    expect(await store.getAllKeys()).toEqual(['x'])
    expect(await store.getAllItems()).toEqual({ x: '1' })
    expect(errors).toMatchObject([{ code: ErrorCode.UNKNOWN, provider: 'b' }, { code: ErrorCode.UNKNOWN }])
    expect(await codeOf(store.clear())).toBe(ErrorCode.UNKNOWN)
    expect(stored()).toEqual([{}, { y: '1' }])

    a.setFault('getAllKeys', offline)
    expect(await codeOf(store.getAllKeys())).toBe(offline.code)
    expect(errors).toHaveLength(5)
  })

  it('have the keys saved before a stricter provider was added, and clear() removes them', async () => {
    const { providers: [cloudKit, drive], store, stored } = device(['cloudKit', 'googleDrive'])
    drive.seed({ 'settings/theme': 'dark', 'ok': '1' })
    const asked = jest.spyOn(cloudKit, 'multiGet')
    expect(await store.getAllItems()).toEqual({ 'settings/theme': 'dark', 'ok': '1' })
    // CloudKit would refuse the whole request for it.
    expect(asked.mock.calls).toEqual([[['ok']]])
    expect((await store.clear()).removed.sort()).toEqual(['ok', 'settings/theme'])
    expect(stored()).toEqual([{}, {}])

    // It is asked for one that it has all the same.
    cloudKit.seed({ 'old/key': '1' })
    drive.seed({ 'settings/theme': 'dark' })
    expect(await store.getAllItems()).toEqual({ 'old/key': '1', 'settings/theme': 'dark' })
    expect(asked.mock.calls.slice(1)).toEqual([[['old/key']]])
    await store.clear()
    expect(stored()).toEqual([{}, {}])
  })

  it('take a key named like a part of every object for what it is', async () => {
    const { providers: [a], store } = device(['a'])
    await a.setItem('__proto__', '{"isAdmin":true}')
    await a.setItem('constructor', '1')
    const items = await store.getAllItems()
    expect(Object.entries(items).sort()).toEqual([['__proto__', '{"isAdmin":true}'], ['constructor', '1']])
    expect(Object.getPrototypeOf(items)).toBe(Object.prototype)
  })

  it('getQuota() gives what each provider knows', async () => {
    const { providers: [, b, c, d], store, errors } = device(['a', 'b', 'c', 'd'])
    const quota = { provider: 'b', usedBytes: 100, totalBytes: 1000 }
    b.getQuota = () => Promise.resolve(quota)
    c.getQuota = () => Promise.reject(new Error('no idea'))
    d.getQuota = () => Promise.resolve({ ...quota, provider: 'd' })
    d.setAvailable(false)
    expect(await store.getQuota()).toEqual([quota])
    expect(errors).toMatchObject([{ message: 'no idea', provider: 'c' }])
  })
})

describe('whether a provider is there', () => {
  /** With an answer that takes a moment, and is remembered for a minute. */
  function setup(options: Partial<CloudStoreOptions> = {}) {
    const all = device(['a'], { availabilityTtlMs: 60_000, ...options })
    const [a] = all.providers
    a.seed({ k: 'v' })
    const probe = jest.fn(() => wait(2).then(() => true))
    a.isAvailable = probe
    return { ...all, a, probe }
  }

  it('is asked once for all the calls of three seconds, or as long as the app says', async () => {
    for (const [availabilityTtlMs, ms] of [[undefined, 3000], [60_000, 60_000]] as const) {
      const { store, probe } = setup({ availabilityTtlMs })
      await Promise.all(['x', 'y', 'z'].map(key => store.getItem(key)))
      await later(ms - 1000, () => store.getItem('k'))
      expect(probe).toHaveBeenCalledTimes(1)
      await later(ms + 1, () => store.getItem('k'))
      expect(probe).toHaveBeenCalledTimes(2)
      // With the clock set back nobody knows how long that was ago.
      await later(-60 * ms, () => store.getItem('k'))
      expect(probe).toHaveBeenCalledTimes(3)
    }
  })

  it('is asked again after a no, and after an account event', async () => {
    const { a, store, probe } = setup()
    probe.mockResolvedValueOnce(false)
    expect(await codeOf(store.getItem('k'))).toBe(ErrorCode.NOT_SIGNED_IN)
    expect(await store.getItem('k')).toBe('v')
    expect(probe).toHaveBeenCalledTimes(2)

    a.emitAccountChange({ status: 'available', identityChanged: false })
    await store.getItem('k')
    expect(probe).toHaveBeenCalledTimes(3)
  })

  /** A call whose question is not answered yet. */
  function asking() {
    const all = setup()
    let answer!: (isThere: boolean) => void
    all.probe.mockImplementationOnce(() => new Promise((resolve) => {
      answer = resolve
    }))
    return { ...all, early: codeOf(all.store.getItem('k')), answer }
  }

  it('is not taken from an answer about the user before', async () => {
    const { a, store, probe, early, answer } = asking()
    a.emitAccountChange({ status: 'available', identityChanged: true })
    answer(true)
    await early
    await store.getItem('k')
    expect(probe).toHaveBeenCalledTimes(2)
  })

  it('is asked again by a call that comes while a no is on its way, which may be from before a sign-in', async () => {
    const { store, probe, early, answer } = asking()
    const late = Promise.all(['k', 'x'].map(key => store.getItem(key)))
    answer(false)
    expect([await early, await late]).toEqual([ErrorCode.NOT_SIGNED_IN, ['v', null]])
    expect(probe).toHaveBeenCalledTimes(2)
  })
})

describe('events', () => {
  it('come from every provider, also from one that is registered later', () => {
    const { providers: [a, b], store } = device()
    const seen: RemoteChangeEvent[] = []
    store.onRemoteChange(e => seen.push(e))
    a.emitRemoteChange({ keys: ['x'] })
    b.emitRemoteChange({ keys: ['y'] })
    const other = createMemoryProvider({ name: 'b' })
    store.registerProvider(other)
    b.emitRemoteChange({ keys: ['of the one before'] })
    other.emitRemoteChange({ keys: ['z'] })
    expect(seen.map(e => [e.provider, e.keys])).toEqual([['a', ['x']], ['b', ['y']], ['b', ['z']]])
  })

  it('stop with the one who no longer listens', () => {
    const { providers: [a], store } = device(['a'])
    const [first, twice] = [jest.fn(), jest.fn()]
    const stopped = jest.fn()
    const subscribe = a.onRemoteChange!.bind(a)
    a.onRemoteChange = (listener) => {
      const off = subscribe(listener)
      return () => {
        stopped()
        off()
      }
    }
    const offs = [first, twice, twice].map(listener => store.onRemoteChange(listener))
    a.emitRemoteChange({ keys: ['1'] })
    offs[0]()
    offs[1]()
    a.emitRemoteChange({ keys: ['2'] })
    expect([first, twice].map(l => l.mock.calls.length)).toEqual([1, 3])
    // For Google Drive that is what ends the polling.
    expect(stopped).not.toHaveBeenCalled()
    offs[2]()
    expect(stopped).toHaveBeenCalledTimes(1)

    store.onRemoteChange(first)
    store.dispose()
    a.emitRemoteChange({ keys: ['3'] })
    expect(first).toHaveBeenCalledTimes(1)
  })

  it('reach the next listener when one throws', () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    const { providers: [a], store } = device(['a'])
    const heard = jest.fn()
    for (const listen of [store.onRemoteChange, store.onAccountChange]) {
      listen(() => {
        throw new Error('a mistake in the app')
      })
      listen(heard)
    }
    a.emitRemoteChange({ keys: ['k'] })
    a.emitAccountChange({ status: 'available', identityChanged: true })
    expect(heard).toHaveBeenCalledTimes(2)
    expect(log).toHaveBeenCalledTimes(2)
    log.mockRestore()
  })
})

it('a provider that does not answer in time is one that cannot be reached', async () => {
  const { providers: [a, b], store } = device(['a', 'b'], { timeoutMs: 10 })
  b.seed({ k: 'v' })
  const never = (): Promise<never> => new Promise(() => undefined)
  Object.assign(a, { getItem: never, setItem: never })
  const calls = [store.getItem('k'), store.setItem('k', 'new'), codeOf(store.getItem('gone'))]
  await wait(30)
  expect(await Promise.all(calls)).toEqual(['v', undefined, ErrorCode.TIMEOUT])
  expect(store.pendingWrites()).toMatchObject([{ key: 'k', lastErrorCode: ErrorCode.TIMEOUT }])

  a.isAvailable = never
  const read = store.getItem('k')
  await wait(10)
  expect(await read).toBe('v')

  // The question who is signed in has a limit of its own, for a store without one.
  const { providers: [c], store: patient } = device(['a'])
  await whileFailing([c], () => patient.setItem('k', 'v'))
  c.getAccountId = never
  const flushed = jest.fn()
  void patient.flushOutbox().then(flushed)
  await wait(29_000)
  expect(flushed).not.toHaveBeenCalled()
  await wait(60_000)
  expect(flushed).toHaveBeenCalledTimes(1)
})

it('an error is reported once, and an onError that throws does no harm', async () => {
  const log = jest.spyOn(console, 'error').mockImplementation(() => undefined)
  const onError = jest.fn(() => {
    throw new Error('a mistake in the app')
  })
  const { providers: [a, b], store, stored } = device(['a', 'b'], { writeMode: 'mirror', onError })
  await whileFailing([a], () => store.multiSet([['x', '1'], ['y', '2']]), expired)
  expect(stored()).toEqual([{}, { x: '1', y: '2' }])
  expect(onError.mock.calls).toMatchObject([[{ ...expired, provider: 'a' }]])
  expect(b.calls.setItem).toBe(1)
  log.mockRestore()
})

it('works without a disk, and with the providers of the package', async () => {
  const provider = createMemoryProvider()
  const onError = jest.fn()
  const store = createCloudStore({ providers: ['memory'], onError })
  store.registerProvider(provider)
  await whileFailing([provider], () => store.setItem('k', 'v'))
  expect(await store.getItem('k')).toBe('v')
  expect(onError.mock.calls).toMatchObject([[offline]])
  around(provider, 'setItem', { before: () => Promise.reject(new Error('offline')) })
  expect(await codeOf(store.setItem('k', 'v'))).toBe(ErrorCode.UNKNOWN)
  for (const name of ['icloudKV', 'cloudKit', 'cloudKitEncrypted', 'googleDrive']) {
    const code = await codeOf(createCloudStore({ providers: [name] }).getItem('k'))
    expect([name, code]).not.toEqual([name, ErrorCode.CONTAINER_MISCONFIGURED])
  }
})
