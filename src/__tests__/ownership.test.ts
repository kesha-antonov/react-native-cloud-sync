import { CloudSyncError } from '../errors'
import { createCloudKitProvider } from '../providers/cloudKit'
import { createGoogleDriveProvider } from '../providers/googleDrive'
import { createMemoryProvider } from '../providers/memory'
import { resolveByModifiedAt } from '../resolvers'
import { createCloudStore, type CloudStore } from '../store'
import type { CloudProvider, CloudStoreOptions, DroppedWrite } from '../types'
import { around, codeOf, later } from './device'
import { disk, each, fakeCloudKits, fakeDrives, fakeSystem, onOwnClock, wait } from './fakes'

/**
 * Not every write gets to every service: one is signed out, another cannot be
 * reached. What is queued for it then is for the account that the same person
 * has there. But a store hears of accounts only, and of those often after the
 * write. It takes the ones that were signed in at the same time to be one
 * person's.
 */

onOwnClock()

type Service = 'cloudKit' | 'googleDrive'
const BOTH = ['cloudKit', 'googleDrive'] as const
const DRIVE = ['googleDrive'] as const
/** With room for five characters at CloudKit. */
const SMALL = { kvMaxBytes: 5, recordMaxBytes: 5 }

type Options = Partial<CloudStoreOptions> & {
  /** Gives another provider in the place of CloudKit. */
  first?: (cloudKit: CloudProvider) => CloudProvider
  shared?: Service
}

/** An app that saves to CloudKit and to Drive. Everybody has accounts of their own, but for one that can be shared. */
function twoServices({ first = p => p, shared, ...options }: Options = {}) {
  const owners: Record<string, string> = {}
  const servers = { cloudKit: fakeCloudKits(owners), googleDrive: fakeDrives(owners) }
  const tokens: Partial<Record<Service, string>> = {}
  let signIns = 0
  /** Somebody signs in to one service, or gets another token there. Null is a sign-out. */
  const signInTo = (service: Service, person: string | null): void => {
    signIns += 1
    tokens[service] = undefined
    if (person == null) return
    tokens[service] = `${service} ${signIns}`
    owners[tokens[service]] = service === shared ? 'both' : person
  }
  /** An hour later a service refuses the tokens it has given out, and whoever is there has got another one. */
  const expire = (service: Service): void => {
    const person = owners[tokens[service] ?? '']
    for (const token of Object.keys(owners)) if (token.startsWith(service)) delete owners[token]
    signInTo(service, person ?? null)
  }
  /** Somebody signs in to these services, and out of the other one whoever was there. */
  const signIn = (person: string, services: readonly Service[] = BOTH): void => {
    for (const service of BOTH) tokens[service] = undefined
    for (const service of services) signInTo(service, person)
  }
  const network = (isThere: boolean, services: readonly Service[] = BOTH): void => {
    for (const service of services) servers[service].state.offline = !isThere
  }

  const dropped: DroppedWrite[] = []
  const outboxStorage = disk()
  const open = (): CloudStore => {
    const cloudKit = createCloudKitProvider({
      containerIdentifier: 'iCloud.test', apiToken: 'api', environment: 'development',
      getAuthToken: () => tokens.cloudKit ?? null, fetchImpl: servers.cloudKit.fetchImpl,
    })
    const googleDrive = createGoogleDriveProvider({
      getAccessToken: () => tokens.googleDrive ?? null, fetchImpl: servers.googleDrive.fetchImpl,
    })
    const providers = [first(cloudKit), googleDrive]
    const store = createCloudStore({
      providers: providers.map(p => p.name), writeMode: 'mirror', outboxStorage, availabilityTtlMs: 0,
      onDropped: d => dropped.push(d), ...options,
    })
    for (const p of providers) store.registerProvider(p)
    return store
  }
  const store = open()
  /** What is stored at CloudKit and at Drive. */
  const has = (person: string) => BOTH.map(service => servers[service].valuesOf(person))
  /** They use the app one after the other, and `k` is of the last one who saved it. */
  const used = async (...people: string[]): Promise<void> => {
    for (const person of people) {
      signIn(person)
      await store.multiSet([['k', person], ['l', person]])
      await wait(5)
    }
  }
  return { store, open, signIn, signInTo, expire, network, servers, has, used, dropped }
}

const both = <T>(value: T): T[] => [value, value]
const flushed = (store: CloudStore) => later(60_000, () => store.flushOutbox())

describe('a removal for a service that is signed out', () => {
  it('is for the account the same person has there, whoever used it last', async () => {
    const { store, signIn, has, used } = twoServices()
    await used('alice', 'bob')
    signIn('alice', DRIVE)
    await store.removeItem('k')
    expect(store.pendingWrites()).toMatchObject([{ provider: 'cloudKit', key: 'k', value: null, accountId: 'alice' }])
    signIn('alice')
    await store.flushOutbox()
    expect([has('alice'), has('bob')]).toEqual([both({ l: 'alice' }), both({ k: 'bob', l: 'bob' })])
  })

  it('is not queued for somebody of whom no account there is known', async () => {
    const { store, open, signIn, servers, has, used } = twoServices()
    await used('alice')
    servers.googleDrive.seed('bob', 'k', 'bob')
    signIn('bob', DRIVE)
    for (const run of [store, open()]) {
      await run.removeItem('k')
      expect(run.pendingWrites()).toEqual([])
    }
    expect(has('alice')).toEqual(both({ k: 'alice', l: 'alice' }))
  })

  it('waits for the other service to say whose it is, and is neither sent nor read until then', async () => {
    for (const isRestarted of [false, true]) {
      const { store: first, open, signIn, network, has, used, dropped } = twoServices()
      await used('alice', 'bob')
      const store = isRestarted ? open() : first
      signIn('alice', DRIVE)
      network(false)
      await store.removeItem('k')
      // As far as anybody can tell it is Bob, and he is back.
      signIn('bob')
      network(true, ['cloudKit'])
      expect(await store.getItem('k')).toBe('bob')
      await flushed(store)
      network(true)
      await flushed(store)
      expect([has('bob'), dropped]).toMatchObject([both({ k: 'bob', l: 'bob' }), both({ reason: 'accountChanged' })])

      // The same again, but it is Alice who comes back.
      signIn('alice', DRIVE)
      network(false)
      await store.removeItem('l')
      signIn('alice')
      network(true)
      await flushed(store)
      expect([has('alice'), has('bob')]).toEqual([both({ k: 'alice' }), both({ k: 'bob', l: 'bob' })])
      store.dispose()
    }
  })

  it('is not for whoever was there last, when it is only just found to be signed out', async () => {
    const { store, signIn, network, has } = twoServices({ availabilityTtlMs: 60_000 })
    signIn('alice', ['cloudKit'])
    await store.setItem('k', 'alice')
    signIn('bob', DRIVE)
    network(false, DRIVE)
    await store.removeItem('k')
    signIn('alice', ['cloudKit'])
    await flushed(store)
    expect(has('alice')[0]).toEqual({ k: 'alice' })
    network(true)
    signIn('alice')
    await flushed(store)
    expect([has('alice')[0], store.pendingWrites()]).toEqual([{ k: 'alice' }, []])
  })

  it('is queued just in case where the last user of the other one has no account there', async () => {
    for (const person of ['alice', 'carol']) {
      const { store, signIn, network, servers, has, used, dropped } = twoServices()
      await used('alice')
      servers.googleDrive.seed('carol', 'k', 'carol')
      signIn('carol', DRIVE)
      await store.getItem('k')
      await store.setItem('l', 'carol')
      signIn(person, DRIVE)
      network(false)
      await store.removeItem('k')
      expect(store.pendingWrites()).toMatchObject([
        { provider: 'googleDrive', key: 'k' }, { provider: 'cloudKit', key: 'k', value: null, sessionOnly: true },
      ])
      network(true)
      signIn('alice')
      await flushed(store)
      expect(has('alice')[0]).toEqual(person === 'alice' ? { l: 'alice' } : { k: 'alice', l: 'alice' })
      expect([store.pendingWrites(), dropped.map(d => d.entry.provider)])
        .toEqual([[], person === 'alice' ? [] : ['googleDrive']])
    }
  })

  it('stays when the system reports another user, until it is known whose it is', async () => {
    const iCloud = createMemoryProvider({ name: 'icloudKV' })
    const { store, signIn, network, dropped } = twoServices({ first: () => iCloud })
    for (const person of ['alice', 'bob']) {
      iCloud.setAccountId(person)
      iCloud.emitAccountChange({ status: 'available', identityChanged: true })
      signIn(person)
      await store.setItem('k', person)
      await wait(5)
    }
    // Alice at Drive, which cannot say so now, while the phone is still Bob's.
    signIn('alice', DRIVE)
    iCloud.setAvailable(false)
    network(false)
    await store.removeItem('k')
    iCloud.setAvailable(true)
    iCloud.setAccountId('alice')
    iCloud.emitAccountChange({ status: 'available', identityChanged: true })
    await flushed(store)
    expect(iCloud.dump()).toEqual({ k: 'bob' })
    network(true)
    await flushed(store)
    expect([iCloud.dump(), store.pendingWrites(), dropped]).toEqual([{}, [], []])
  })
})

it('what waits for somebody is not shown to somebody else, who is signed in elsewhere', async () => {
  const { store, signIn, network, used } = twoServices()
  await used('bob', 'alice')
  network(false, DRIVE)
  await store.setItem('k', 'newer')
  signIn('bob', ['cloudKit'])
  expect([await store.getItem('k'), store.pendingWrites()]).toEqual(['bob', []])
  signIn('alice', ['cloudKit'])
  expect([await store.getItem('k'), store.pendingWrites()])
    .toMatchObject(['newer', [{ provider: 'googleDrive', value: 'newer', accountId: 'alice' }]])
})

it('what somebody has is safe from the next user, also at or from a provider that cannot name either', async () => {
  type Place = 'dropbox' | 'googleDrive'
  const KEYS = ['removed', 'replaced', 'removed and replaced']
  /** Alice has signed out of the first one, where a newer value of hers waits. Bob is at the second one. */
  const places: [away: Place, here: Place, isReporting: boolean][]
    = [['googleDrive', 'dropbox', true], ['dropbox', 'googleDrive', true], ['dropbox', 'googleDrive', false]]
  const setups = places.flatMap(([away, here, isReporting]) => (['mirror', 'failover'] as const).flatMap(writeMode =>
    ['nothing', 'a read', 'a restart'].flatMap(first => [true, false].flatMap(isClear =>
      // If he was there before, nobody notices that he comes back.
      [true, false].map(isNew => ({ away, here, isReporting, writeMode, first, isClear, isNew }))))))
  await Promise.all(setups.map(async (setup) => {
    const { away, here, isReporting, writeMode, first, isClear, isNew } = setup
    const dropbox = fakeSystem('dropbox')
    const { store, open, signIn, network, has, dropped } = twoServices({ writeMode, first: () => ({
      ...dropbox.connect(), getAccountId: undefined, ...(isReporting ? {} : { onAccountChange: undefined }),
    }) })
    const signInAt = (person: string, at: Place[]): void => {
      dropbox.signIn(at.includes('dropbox') ? person : null)
      signIn(person, at.includes('googleDrive') ? DRIVE : [])
    }
    const waiting = KEYS.map(key => `${key} (queued)`)
    signInAt('alice', ['dropbox', 'googleDrive'])
    await store.multiSet([...KEYS, ...waiting].map(key => [key, 'alice']))
    await store.migrate({ from: 'dropbox', to: 'googleDrive' })
    if (!isNew) {
      signInAt('bob', [here])
      await store.getAllKeys()
    }
    signInAt('alice', [away])
    await store.getAllKeys()
    dropbox.state.offline = true
    network(false)
    await store.multiSet(waiting.map(key => [key, 'alice, newer']))
    dropbox.state.offline = false
    network(true)

    signInAt('bob', [here])
    if (first === 'a read') await store.getAllKeys()
    if (first === 'a restart') store.dispose()
    const next = first === 'a restart' ? open() : store
    for (const key of isClear ? [] : [...KEYS, ...waiting]) {
      if (key.startsWith('removed')) await next.removeItem(key)
      if (key.includes('replaced')) await next.setItem(key, 'bob')
    }
    if (isClear) await next.clear()

    signInAt('alice', ['dropbox', 'googleDrive'])
    await flushed(next)
    const hers: Record<string, unknown> = away === 'dropbox' ? dropbox.valuesOf('alice') : has('alice')[1]
    expect({ ...setup, keys: Object.keys(hers).sort() }).toEqual({ ...setup, keys: [...KEYS, ...waiting].sort() })
    expect({ ...setup, values: Object.values(hers).filter(value => !String(value).startsWith('alice')) })
      .toEqual({ ...setup, values: [] })
    // What was given up for that, the app has heard of.
    const given = dropped.flatMap(({ entry: { key, value } }) => (value === 'alice, newer' ? [key] : []))
    expect({ ...setup, given: given.sort() })
      .toEqual({ ...setup, given: waiting.filter(key => hers[key] !== 'alice, newer').sort() })
  }))
})

it('a removal is for the one on record where nobody can say more, unless several people use the app', async () => {
  for (const people of [['bob'], ['alice', 'bob']]) {
    const dropbox = fakeSystem('dropbox')
    const { store, open, signIn, servers: { googleDrive }, has } = twoServices({
      first: () => ({ ...dropbox.connect(), getAccountId: undefined }),
    })
    const comes = (person: string): void => {
      dropbox.signIn(person)
      signIn(person, DRIVE)
    }
    for (const person of people) {
      comes(person)
      await store.setItem('k', person)
      await wait(5)
    }
    store.dispose()
    // The first of them again, by the next launch. Drive refuses the token, and does not say whose it is.
    const next = open()
    comes(people[0])
    googleDrive.state.answer = () => googleDrive.reply({}, 401)
    await next.removeItem('k')
    googleDrive.state.answer = null
    comes('bob')
    await flushed(next)
    expect(has('bob')[1]).toEqual(people.length > 1 ? { k: 'bob' } : {})
    next.dispose()
  }
})

describe('an account that a family shares', () => {
  /** They share the one at Drive. Alice has used all three services, and `l` waits for CloudKit. */
  const family = async (options: Options = {}) => {
    const icloud = fakeSystem('icloudKV')
    const all = twoServices({ providers: ['icloudKV', ...BOTH], shared: 'googleDrive', ...options })
    const { store, signIn, network } = all
    store.registerProvider(icloud.connect())
    /** Somebody signs in to these services, and out of the others. */
    const comes = async (person: string, services: readonly (Service | 'icloudKV')[]): Promise<void> => {
      await wait(5)
      icloud.signIn(services.includes('icloudKV') ? person : null)
      signIn(person, BOTH.filter(service => services.includes(service)))
    }
    await comes('alice', ['icloudKV', ...BOTH])
    await store.multiSet([['k', '1'], ['l', '1']])
    network(false, ['cloudKit'])
    await store.setItem('l', '2')
    network(true)
    return { ...all, icloud, comes }
  }

  it('makes nobody somebody else where another service knows better', async () => {
    const { store, comes, has } = await family()
    // He has no account at CloudKit, as far as anybody knows.
    await comes('bob', ['icloudKV', 'googleDrive'])
    await store.removeItem('k')
    await store.setItem('l', '3')
    await comes('alice', ['cloudKit'])
    await flushed(store)
    expect(has('alice')[0]).toEqual({ k: '1', l: '1' })
  })

  it('is no reason to take the one who was there last for the one who is there now', async () => {
    for (const next of ['alice', 'bob']) {
      const { store, comes, has } = await family()
      await comes('bob', BOTH)
      await store.multiSet([['k', 'bob'], ['l', 'bob']])
      await comes('alice', ['icloudKV', 'googleDrive'])
      await store.removeItem('k')
      await comes(next, ['cloudKit'])
      await flushed(store)
      expect([next, has(next)[0]]).toEqual([next, next === 'bob' ? { k: 'bob', l: 'bob' } : { l: '1' }])
    }
  })

  it('does not say who somebody is as long as another service may still tell', async () => {
    for (const person of ['alice', 'bob']) {
      const { store, icloud, comes, network, has } = await family()
      await comes('bob', ['icloudKV', 'googleDrive'])
      await store.setItem('m', '3')
      await comes(person, BOTH)
      network(false, ['cloudKit'])
      await store.removeItem('k')
      icloud.signIn('alice')
      await flushed(store)
      expect(icloud.valuesOf('alice')).toMatchObject({ k: '1' })
      network(true)
      await flushed(store)
      await flushed(store)
      expect([person, 'k' in icloud.valuesOf('alice'), 'k' in has(person)[0]])
        .toEqual([person, person === 'bob', false])
    }
  })

  it('does not make it theirs what another one has where their value has no room', async () => {
    const tiering = { kvMaxBytes: 5, recordMaxBytes: 1000 }
    for (const how of ['at once', 'later', 'after a restart'] as const) {
      const isLater = how !== 'at once'
      const { store, open, icloud, comes, network } = await family({
        providers: ['icloudKV', 'googleDrive', 'cloudKit'], writeMode: isLater ? 'mirror' : 'failover', tiering,
      })
      await comes('bob', BOTH)
      await store.multiSet([['m', '3'], ['n', isLater ? '3' : 'three of them']])
      network(!isLater)
      await store.setItem('k', 'bob has a lot to say')
      network(true)
      await comes('alice', ['icloudKV', 'googleDrive'])
      if (how === 'after a restart') store.dispose()
      const next = how === 'after a restart' ? open() : store
      if (next !== store) next.registerProvider(icloud.connect())
      await flushed(next)
      await flushed(next)
      expect([how, icloud.valuesOf('alice')]).toMatchObject([how, { k: '1' }])
    }
  })

  it('leaves her copy alone also when he was never seen at the shared one', async () => {
    const tiering = { kvMaxBytes: 5, recordMaxBytes: 1000 }
    const { store, icloud, comes, network } = await family({ tiering })
    network(false, DRIVE)
    await comes('bob', BOTH)
    await store.setItem('k', 'bob has a lot to say')
    await comes('alice', ['icloudKV', 'googleDrive'])
    network(true)
    await flushed(store)
    await flushed(store)
    expect(icloud.valuesOf('alice')).toMatchObject({ k: '1' })
  })
})

it('one person with two accounts at one service has their older copies removed all the same', async () => {
  const icloud = fakeSystem('icloudKV')
  const { store, open, signInTo, network, dropped } = twoServices({
    providers: ['icloudKV', ...BOTH], tiering: { kvMaxBytes: 5, recordMaxBytes: 1000 },
  })
  store.registerProvider(icloud.connect())
  icloud.signIn('me')
  signInTo('cloudKit', 'me')
  for (const account of ['at home', 'at work']) {
    signInTo('googleDrive', account)
    await store.setItem('k', '1')
    await wait(5)
  }
  signInTo('googleDrive', null)
  network(false)
  await store.setItem('k', 'a lot more than that')
  store.dispose()
  const next = open()
  next.registerProvider(icloud.connect())
  network(true)
  await flushed(next)
  expect([await next.getItem('k'), icloud.valuesOf('me'), dropped]).toEqual(['a lot more than that', {}, []])
})

it('nobody hears of a write that the only user has made anew before a service could name them', async () => {
  const { store, open, signIn, network, has, dropped } = twoServices()
  signIn('alice')
  network(false)
  await store.setItem('k', '1')
  store.dispose()
  const next = open()
  await next.setItem('k', '2')
  network(true)
  await flushed(next)
  expect([has('alice'), dropped]).toEqual([both({ k: '2' }), []])
})

describe('what is queued for a provider that names nobody, while nobody can say who is there', () => {
  /**
   * Alice has `k` waiting everywhere. Then somebody goes on, without an account
   * at the one that names nobody. The account at Drive is the family's.
   */
  const start = async (writer: string, isKnown = true, getAccountId?: CloudProvider['getAccountId']) => {
    const dropbox = fakeSystem('dropbox')
    const all = twoServices({ providers: ['dropbox', ...BOTH], shared: 'googleDrive' })
    const { store, signIn, network, dropped } = all
    store.registerProvider({ ...dropbox.connect(), getAccountId })
    network(isKnown)
    dropbox.signIn('alice')
    signIn('alice')
    await store.multiSet([['k', '1'], ['l', '1']])
    dropbox.state.offline = true
    network(false)
    await store.setItem('k', '2')
    dropbox.signIn(null)
    signIn(writer)
    await store.setItem('k', '3')
    await store.removeItem('l')
    dropbox.state.offline = false
    /** What the app was told did not get there, and what waits. */
    const lost = () => dropped.filter(d => d.entry.provider === 'dropbox').map(d => d.entry.value).sort()
    const left = () => store.pendingWrites().filter(e => e.provider === 'dropbox').map(e => e.key)
    return { ...all, dropbox, lost, left, has: () => dropbox.valuesOf('alice') }
  }
  const old = { k: '1', l: '1' }

  it('waits until another one can say whose it is', async () => {
    for (const writer of ['alice', 'bob']) {
      const { store, dropbox, signIn, network, has, lost, left, dropped } = await start(writer)
      dropbox.signIn('alice')
      signIn('alice')
      expect(await store.multiGet(['k', 'l'])).toEqual([['k', '1'], ['l', '1']])
      await flushed(store)
      expect([has(), dropped]).toEqual([old, []])

      network(true)
      const isHers = writer === 'alice'
      expect(await store.getItem('k')).toBe(isHers ? '3' : '1')
      await flushed(store)
      expect([writer, has(), lost()]).toEqual([writer, ...(isHers ? [{ k: '3' }, []] : [old, ['2', '3']])])
      // By now it is known whether several people use the app.
      dropbox.signIn(null)
      await store.removeItem('k')
      expect(left()).toEqual(isHers ? ['k'] : [])
    }
  })

  it('is no different where it always answers that it cannot tell', async () => {
    for (const writer of ['alice', 'bob']) {
      const { store, dropbox, signIn, network, has, left } = await start(writer, true, () => Promise.resolve(null))
      dropbox.signIn('alice')
      signIn('alice')
      await flushed(store)
      expect([has(), left()]).toEqual([old, ['l']])
      network(true)
      expect(await store.getAllKeys()).toEqual(writer === 'alice' ? ['k'] : ['k', 'l'])
      await flushed(store)
      expect([writer, has(), left()]).toEqual([writer, writer === 'alice' ? { k: '1' } : old, []])
    }
  })

  it('gives way to the next write to the key', async () => {
    for (const writer of ['alice', 'bob'])
      for (const isBack of [true, false]) {
        const { store, dropbox, signIn, network, has, lost } = await start(writer)
        network(true)
        if (isBack) dropbox.signIn('alice')
        signIn('alice')
        await store.multiSet([['k', '4'], ['l', '4']])
        dropbox.signIn('alice')
        await flushed(store)
        // While she is signed out there, only one who uses the app alone is sure to be the one who was there before.
        const isHers = writer === 'alice'
        const expected = isHers ? [{ k: '4', l: '4' }, []] : isBack ? [{ k: '4', l: '4' }, ['3']] : [old, ['2', '3']]
        expect([writer, isBack, has(), lost()]).toEqual([writer, isBack, ...expected])
      }

    // Nor is anybody taken for the same person while nobody can say it.
    const { store, signIn, lost, left } = await start('bob')
    signIn('alice')
    await store.setItem('k', '4')
    expect([lost(), left()]).toEqual([['2', '3'], ['l']])
  })

  it('goes when somebody else signs in there', async () => {
    const { dropbox, has, left, lost } = await start('alice')
    dropbox.signIn('carol')
    await wait(0)
    expect([left(), lost()]).toEqual([[], ['2', '3', null]])
    expect([has(), dropbox.valuesOf('carol')]).toEqual([old, {}])
  })

  it('is given up with a report once the only one that could have said it has another user', async () => {
    const [icloud, dropbox] = [fakeSystem('icloudKV'), fakeSystem('dropbox')]
    let isKnown = true
    const all = twoServices({ providers: ['icloudKV', 'dropbox'] })
    const open = (): CloudStore => {
      const store = all.open()
      const p = icloud.connect()
      const notNow = () => Promise.reject(new CloudSyncError('ERR_TIMEOUT', 'later'))
      const getAccountId = () => (isKnown ? p.getAccountId!() : notNow())
      store.registerProvider({ ...p, getAccountId })
      store.registerProvider({ ...dropbox.connect(), getAccountId: undefined })
      return store
    }
    for (const system of [icloud, dropbox]) system.signIn('alice')
    const first = open()
    await first.setItem('k', '1')
    first.dispose()

    isKnown = false
    const store = open()
    dropbox.state.offline = true
    await store.setItem('k', '2')
    dropbox.signIn(null)
    await store.setItem('k', '3')
    expect(store.pendingWrites()).toMatchObject([{ provider: 'dropbox', value: '3' }])
    icloud.signIn('bob')
    await wait(0)
    expect(all.dropped.map(d => [d.entry.value, d.reason])).toEqual([['3', 'accountChanged'], ['2', 'accountChanged']])
    expect(store.pendingWrites()).toEqual([])
  })

  it('does not wait for those who can never say it, unless several people use the app', async () => {
    // Nobody was ever named, so there is nobody to tell her from.
    const { store, dropbox, has } = await start('alice', false)
    dropbox.signIn('alice')
    await flushed(store)
    expect(has()).toEqual({ k: '3' })

    for (const next of ['alice', 'bob']) {
      const { store, dropbox, signIn, expire, network, has, lost } = await start('alice')
      for (const service of BOTH) expire(service)
      network(true)
      signIn(next)
      await store.getItem('k')
      dropbox.signIn('alice')
      await flushed(store)
      expect([next, has(), lost()]).toEqual([next, ...(next === 'alice' ? [{ k: '3' }, []] : [old, ['2', '3']])])
    }
  })

  it('is not hers because of an account that others have used as well', async () => {
    const { store, dropbox, signIn, expire, network, has, lost } = await start('bob')
    expire('cloudKit')
    network(true)
    // Now it is known who shares the one at Drive with her.
    await store.setItem('m', '4')
    dropbox.signIn('alice')
    signIn('alice')
    await flushed(store)
    expect([has(), lost()]).toEqual([old, ['2', '3']])
  })

  it('is sent for whoever is there next, also after the app has started again', async () => {
    const dropbox = fakeSystem('dropbox')
    const all = twoServices({ providers: ['dropbox'] })
    const open = (): CloudStore => {
      const store = all.open()
      store.registerProvider({ ...dropbox.connect(), getAccountId: () => Promise.resolve(null) })
      return store
    }
    const store = open()
    for (const person of ['alice', 'bob']) {
      dropbox.signIn(person)
      await store.setItem('k', '1')
    }
    dropbox.state.offline = true
    await store.setItem('k', '2')
    store.dispose()
    dropbox.state.offline = false
    const next = open()
    expect(await next.getItem('k')).toBe('2')
    await flushed(next)
    expect(dropbox.valuesOf('bob')).toEqual({ k: '2' })
  })

  it('is settled by name where the provider can say it after all', async () => {
    for (const [writer, isExpired] of [['alice', false], ['alice', true], ['bob', false]] as const) {
      let name: string | null = null
      const { store, dropbox, signIn, expire, network, has } = await start(writer, true, () => Promise.resolve(name))
      if (isExpired) for (const service of BOTH) expire(service)
      name = 'alice'
      dropbox.signIn('alice')
      network(true)
      signIn('alice')
      await store.getItem('k')
      await flushed(store)
      expect([writer, isExpired, has()]).toEqual([writer, isExpired, writer === 'alice' ? { k: '1' } : old])
    }
  })

  it('is not waited for by what others have queued', async () => {
    const dropbox = fakeSystem('dropbox')
    const { store, open, signIn, network, expire, has } = twoServices({ providers: ['dropbox', ...BOTH] })
    const provider = { ...dropbox.connect(), getAccountId: () => Promise.resolve(null) }
    store.registerProvider(provider)
    dropbox.signIn('alice')
    signIn('alice')
    await store.setItem('k', '1')
    signIn('alice', ['cloudKit'])
    network(false)
    const next = open()
    next.registerProvider(provider)
    await next.removeItem('k')
    // By now CloudKit cannot say either who that was.
    expire('cloudKit')
    network(true)
    signIn('alice')
    dropbox.signIn(null)
    await flushed(next)
    expect([has('alice'), next.pendingWrites()]).toEqual([[{}, {}], []])
  })

  it('nor does it make anybody else out to be the one on record', async () => {
    const dropbox = fakeSystem('dropbox')
    const { store, signIn, servers: { googleDrive }, has } = twoServices({
      first: () => ({ ...dropbox.connect(), getAccountId: () => Promise.resolve(null) }),
      providers: ['dropbox', 'googleDrive'],
    })
    for (const person of ['alice', 'bob']) {
      dropbox.signIn(person)
      signIn(person, DRIVE)
      if (person === 'alice') await store.setItem('k', '1')
    }
    // Before Drive could say that this is Bob, he signs out there.
    googleDrive.state.offline = true
    googleDrive.state.before = () => signIn('bob', [])
    await store.removeItem('k')
    googleDrive.state.offline = false
    googleDrive.state.before = null
    signIn('alice', DRIVE)
    await flushed(store)
    expect([has('alice')[1], store.pendingWrites()]).toEqual([{ k: '1' }, []])
  })

  it('does not wait where somebody was signed in all along', async () => {
    const dropbox = fakeSystem('dropbox')
    const { store, signIn, network } = twoServices({
      first: () => ({ ...dropbox.connect(), getAccountId: undefined }),
      providers: ['googleDrive', 'dropbox'],
      writeMode: 'failover',
    })
    signIn('alice', DRIVE)
    dropbox.signIn('alice')
    await store.setItem('l', '1')
    signIn('alice', [])
    dropbox.state.offline = true
    await store.setItem('k', '2')
    signIn('alice', DRIVE)
    network(false)
    await store.setItem('k', '3')
    dropbox.state.offline = false
    await flushed(store)
    expect(dropbox.valuesOf('alice')).toEqual({ k: '3' })
  })
})

describe('a value that nobody could name the user of yet', () => {
  it('is neither sent nor shown to whoever signs in next, also while nobody can name them', async () => {
    const { store, signIn, network, servers, has, dropped } = twoServices()
    signIn('alice')
    network(false)
    await store.setItem('k', 'alice')
    signIn('bob')
    network(true)
    for (const service of BOTH) servers[service].state.namesNobody = true
    expect(await store.getItem('k')).toBeNull()
    expect(await flushed(store)).toMatchObject({ drained: 0, remaining: 2 })
    for (const service of BOTH) servers[service].state.namesNobody = false
    await flushed(store)
    expect([has('bob'), dropped]).toMatchObject([both({}), both({ reason: 'accountChanged' })])
  })

  it('is read in the sign-in it was made in, also when the app has started without a network', async () => {
    const { store, open, signIn, network, used } = twoServices()
    await used('alice')
    store.dispose()
    network(false)
    const next = open()
    await next.setItem('k', 'new')
    expect([await next.getItem('k'), await next.multiGet(['k'])]).toEqual(['new', [['k', 'new']]])
    signIn('bob')
    expect(await codeOf(next.getItem('k'))).toBe('ERR_NETWORK_UNAVAILABLE')
  })

  it('is not shown to the one it was taken to be of, once it turns out to be another one\'s', async () => {
    const { store, signIn, network, used, dropped } = twoServices()
    await used('bob', 'alice')
    network(false)
    await store.setItem('k', 'alice again')
    // To all appearances it is Alice still.
    signIn('bob', DRIVE)
    await store.setItem('k', 'bob again')
    expect(store.pendingWrites()).toMatchObject([{ provider: 'cloudKit', value: 'bob again', accountId: 'alice' }, {}])
    signIn('alice')
    network(true)
    expect(await store.getItem('k')).toBe('alice')
    expect(dropped).toMatchObject([{ reason: 'accountChanged', entry: { provider: 'cloudKit', value: 'alice again' } }])
  })

  it('waits as long as nobody can be asked for it, also while the one who was there before is back', async () => {
    const { store, signIn, network, has, used, dropped } = twoServices()
    await used('alice')
    network(false)
    signIn('bob')
    await store.removeItem('k')
    network(true)
    signIn('alice')
    await store.getItem('l')
    await wait(5)
    network(false)
    expect(await flushed(store)).toMatchObject({ remaining: 2, dropped: [] })
    network(true)
    await flushed(store)
    expect(has('alice')).toEqual(both({ k: 'alice', l: 'alice' }))
    expect(dropped).toMatchObject(both({ reason: 'accountChanged', entry: { key: 'k', accountId: 'bob' } }))
  })

  it('is not taken for that of the one on record when its user has just signed out of the other one', async () => {
    const { store, open, signIn, signInTo, network, has, used, dropped } = twoServices({
      writeMode: 'failover', availabilityTtlMs: 60_000,
    })
    for (const person of ['bob', 'alice']) {
      await used(person)
      await store.getAllKeys()
      await wait(5)
    }
    store.dispose()
    const next = open()
    signIn('alice', DRIVE)
    await next.getItem('k')
    network(false)
    await next.setItem('k', 'alice again')
    signIn('bob')
    signInTo('googleDrive', null)
    await next.setItem('k', 'bob again')
    network(true)
    signIn('alice')
    await flushed(next)
    expect([has('alice'), next.pendingWrites()]).toEqual([[{ k: 'alice', l: 'alice' }, {}], []])
    expect(dropped.map(({ entry: { provider, value }, reason }) => [provider, value, reason]).sort()).toEqual([
      ['cloudKit', 'bob again', 'accountChanged'],
      ['googleDrive', 'alice again', 'accountChanged'],
      ['googleDrive', 'bob again', 'accountChanged'],
    ])
  })

  it('is told by the other service once the token it was made with has expired', async () => {
    interface Case {
      /** Who has used the app before, and with which services. The last one is on record at Drive. */
      people?: string[]
      used?: readonly Service[]
      offline?: readonly Service[]
      expired?: readonly Service[]
      options?: Options
      /** Who saves, and who is there an hour later, and at which services. */
      by: string
      next: string
      at?: readonly Service[]
    }
    /** Has a provider say that somebody else is there, if it is one that does. */
    let report = (): void => {}
    const play = async ({ people = ['bob', 'alice'], offline = BOTH, expired = DRIVE, ...played }: Case) => {
      const { options, by, next, at, used } = played
      const setup = twoServices(options)
      for (const person of people) {
        setup.signIn(person, used)
        await setup.store.setItem('k', person)
        await wait(5)
      }
      setup.network(false, offline)
      setup.signIn(by)
      report()
      await setup.store.setItem('k', 'new')
      setup.signIn(next, at)
      if (next !== by) report()
      for (const service of expired) setup.expire(service)
      return setup
    }
    /** What each of them has at Drive then, and how many writes to it were given up. */
    const outcome = ({ has, dropped }: ReturnType<typeof twoServices>) =>
      [has('alice')[1].k, has('bob')[1].k, dropped.filter(d => d.entry.provider === 'googleDrive').length]

    /** A provider of the app's own, which only knows who is there now. */
    const silent = { first: (cloudKit: CloudProvider): CloudProvider => ({ ...cloudKit }) }
    const reporting = { first: (cloudKit: CloudProvider): CloudProvider => ({
      ...cloudKit,
      onAccountChange: (listener) => {
        report = () => listener({ provider: 'cloudKit', status: 'available', identityChanged: true })
        return () => {}
      },
    }) }
    await each<[Case, unknown[]]>({
      'Bob, whom CloudKit has named':
        [{ people: ['alice'], offline: DRIVE, expired: BOTH, by: 'bob', next: 'alice' }, ['alice', undefined, 1]],
      'Bob, whom it can name by now': [{ people: ['alice'], by: 'bob', next: 'alice' }, ['alice', undefined, 1]],
      'Bob, who was there before': [{ by: 'bob', next: 'alice' }, ['alice', 'bob', 1]],
      'Bob, who is there again': [{ by: 'bob', next: 'bob' }, ['alice', 'new', 0]],
      'the first one to use it, who is at Drive only by now':
        [{ people: [], offline: DRIVE, by: 'alice', next: 'alice', at: DRIVE }, ['new', undefined, 0]],
      'an account that nothing is known of': [
        { people: ['alice'], used: DRIVE, offline: DRIVE, by: 'alice', next: 'alice', at: DRIVE },
        ['new', undefined, 0],
      ],
      'nobody, so that it is Alice still': [{ expired: BOTH, by: 'alice', next: 'alice' }, ['new', 'bob', 0]],
      'only who is there now': [{ options: silent, by: 'alice', next: 'bob' }, ['alice', 'bob', 1]],
      'who is there now, and that they are new':
        [{ options: reporting, by: 'alice', next: 'bob' }, ['alice', 'bob', 1]],
      'who is there now, and nobody else was':
        [{ options: reporting, by: 'bob', next: 'bob' }, ['alice', 'new', 0]],
    }, async ([played, expected]) => {
      const setup = await play(played)
      setup.network(true)
      await flushed(setup.store)
      expect(outcome(setup)).toEqual(expected)
    })

    // It waits until CloudKit can be asked, but not where nobody else was ever seen at Drive.
    for (const people of [['bob', 'alice'], ['alice']]) {
      const isWaiting = people.length > 1
      const setup = await play({ people, by: 'alice', next: 'alice' })
      setup.network(true, DRIVE)
      expect(await flushed(setup.store)).toMatchObject({ remaining: isWaiting ? 2 : 1 })
      expect(outcome(setup)[0]).toBe(isWaiting ? 'alice' : 'new')
      setup.network(true)
      await flushed(setup.store)
      expect(outcome(setup)).toEqual(['new', isWaiting ? 'bob' : undefined, 0])
    }
  })

  it('is still theirs once it has become a removal, also when they were never named while signed in', async () => {
    for (const next of ['alice', 'bob']) {
      const { store, signIn, network, servers, has } = twoServices({ tiering: SMALL })
      for (const person of ['alice', 'bob']) servers.cloudKit.seed(person, 'k', person)
      signIn('alice')
      network(false, ['cloudKit'])
      await store.setItem('k', 'small')
      await store.setItem('k', 'a large value')
      expect(store.pendingWrites()).toMatchObject([{ provider: 'cloudKit', key: 'k', value: null }])
      signIn(next)
      network(true)
      expect(await store.getItem('k')).toBe(next === 'bob' ? 'bob' : 'a large value')
      await flushed(store)
      expect([has('alice')[0], has('bob')[0]]).toEqual([next === 'bob' ? { k: 'alice' } : {}, { k: 'bob' }])
    }
  })

  it('gives way to a newer one of the same sign-in, though somebody else was the last one there', async () => {
    for (const isNamed of [true, false]) {
      const { store, signIn, signInTo, network, servers, has, used, dropped } = twoServices({
        writeMode: 'failover', resolve: resolveByModifiedAt(),
      })
      await used('alice', 'bob')
      signInTo('cloudKit', 'alice')
      await store.setItem('l', 'alice')
      signIn('alice', DRIVE)
      network(false)
      await store.setItem('k', 'older')
      signInTo('cloudKit', 'alice')
      network(true, ['cloudKit'])
      servers.cloudKit.state.namesNobody = !isNamed
      await store.setItem('k', 'newer')
      servers.cloudKit.state.namesNobody = false
      network(true)
      await flushed(store)
      expect([await store.getItem('k'), has('alice').map(({ k }) => k), dropped]).toEqual(['newer', both('newer'), []])
      expect(has('bob')[0]).toEqual({ k: 'bob', l: 'bob' })
      store.dispose()
    }
  })
})

describe('somebody who signs in while a call is running', () => {
  /** iCloud, which reports a switch, and Drive, which does not. Alice is there, and what she has at both is small. */
  async function iCloudAndDrive(options: Options = {}) {
    const iCloud = fakeSystem('icloudKV')
    const provider = iCloud.connect()
    const all = twoServices({ first: () => provider, tiering: SMALL, ...options })
    for (const person of ['bob', 'alice']) {
      iCloud.signIn(person)
      await all.used(person)
    }
    const { state, valuesOf } = all.servers.googleDrive
    return { ...all, iCloud, provider, drive: state, atDrive: () => valuesOf('alice') }
  }
  const gone = (entry: object) => ({ reason: 'accountChanged', entry: { provider: 'icloudKV', key: 'k', ...entry } })

  it('to iCloud has no bearing on what the call has to do at Drive', async () => {
    const removal = await iCloudAndDrive()
    removal.signIn('alice', [])
    around(removal.provider, 'removeItem', { after: () => removal.iCloud.signIn('bob') })
    await removal.store.removeItem('k')
    expect(removal.store.pendingWrites())
      .toMatchObject([{ provider: 'googleDrive', key: 'k', value: null, accountId: 'alice' }])
    removal.signIn('alice', DRIVE)
    await removal.store.flushOutbox()
    expect([removal.atDrive(), removal.dropped]).toEqual([{ l: 'alice' }, []])

    // The value that Drive was still to get gives way to the newer one all the same.
    const write = await iCloudAndDrive()
    write.network(false, DRIVE)
    await write.store.setItem('k', 'older')
    around(write.provider, 'setItem', { after: () => write.iCloud.signIn('bob') })
    await write.store.setItem('k', 'newer')
    write.network(true, DRIVE)
    await flushed(write.store)
    expect([write.atDrive(), write.dropped]).toEqual([{ k: 'newer', l: 'alice' }, []])
  })

  it('to iCloud ends what the call had still to do there, which the app hears of', async () => {
    const { store, iCloud, drive, atDrive, dropped } = await iCloudAndDrive()
    drive.before = () => iCloud.signIn('bob')
    await store.setItem('k', 'a large value')
    expect([atDrive().k, ...['alice', 'bob'].map(person => iCloud.valuesOf(person).k)])
      .toEqual(['a large value', 'alice', 'bob'])
    expect(dropped).toMatchObject([gone({ value: null })])

    // A removal gets to Drive first in failover, and so does a value where that is preferred.
    const orders: [Options, (store: CloudStore) => Promise<void>, string | null][] = [
      [{ writeMode: 'failover' }, store => store.removeItem('k'), null],
      [{ providers: ['googleDrive', 'icloudKV'] }, store => store.setItem('k', 'new'), 'new'],
    ]
    for (const [options, call, value] of orders) {
      const all = await iCloudAndDrive(options)
      if (value == null) all.servers.googleDrive.seed('alice', 'k', 'alice')
      all.drive.before = (request) => {
        if (/^(PATCH|DELETE)/.test(request)) all.iCloud.signIn('bob')
      }
      await call(all.store)
      expect([all.atDrive().k ?? null, all.iCloud.valuesOf('bob').k, all.dropped])
        .toMatchObject([value, 'bob', [gone({ value })]])
    }
  })

  it('to Drive leaves what the call had still to do there to the next time its user is back', async () => {
    for (const value of ['new', null]) {
      const { store, signInTo, provider, atDrive, dropped } = await iCloudAndDrive()
      const isMade = { after: () => signInTo('googleDrive', 'bob') }
      around(provider, value == null ? 'removeItem' : 'setItem', isMade)
      await (value == null ? store.removeItem('k') : store.setItem('k', value))
      expect([atDrive().k, store.pendingWrites()]).toEqual(['alice', []])
      signInTo('googleDrive', 'alice')
      await flushed(store)
      expect([atDrive().k ?? null, dropped]).toEqual([value, []])
    }
  })

  it('to iCloud makes a write fail that was only waiting to get there', async () => {
    const failing = await iCloudAndDrive()
    failing.iCloud.state.offline = failing.drive.full = true
    failing.drive.before = () => failing.iCloud.signIn('bob')
    expect(await codeOf(failing.store.setItem('k', 'new'))).toBe('ERR_QUOTA_EXCEEDED')
    expect([failing.store.pendingWrites(), failing.dropped]).toMatchObject([[], [gone({ value: 'new' })]])

    const routed = await iCloudAndDrive({ writeMode: 'failover' })
    routed.iCloud.state.offline = true
    routed.drive.before = () => wait(5).then(() => routed.iCloud.signIn('bob'))
    expect(await codeOf(routed.store.multiSet([['k', 'new'], ['l', 'a large value']]))).toBe('ERR_CANCELLED')
    expect(routed.atDrive().l).toBe('a large value')
    expect(routed.dropped).toMatchObject([gone({ value: 'new' }), gone({ key: 'l', value: null })])
  })

  it('to a service that nobody was signed in to has no part in the call', async () => {
    await each<(store: CloudStore) => Promise<unknown>>({
      'a value': store => store.setItem('k', 'alice'),
      'a value too large for it': store => store.setItem('k', 'alice has a lot to say'),
      'a removal': store => store.removeItem('k'),
      'a read': store => store.getItem('k'),
      'a listing': store => store.getAllItems(),
    }, async (call) => {
      const setups = (['icloudKV', 'cloudKit'] as const).flatMap(service =>
        (['failover', 'mirror'] as const).flatMap(writeMode =>
          [false, true].map(isQueued => ({ service, writeMode, isQueued }))))
      await Promise.all(setups.map(async ({ service, writeMode, isQueued }) => {
        const iCloud = fakeSystem('icloudKV')
        const { store, servers, signIn, used } = twoServices({
          writeMode, tiering: SMALL, resolve: resolveByModifiedAt(),
          ...(service === 'icloudKV' ? { first: iCloud.connect } : {}),
        })
        for (const person of ['alice', 'bob']) {
          iCloud.signIn(person)
          await used(person)
          // Which gets to both of them in any mode.
          await store.getAllItems()
          await wait(5)
        }
        // Bob was the last one there, so that nothing is reported when he comes back.
        iCloud.signIn(null)
        signIn('alice', DRIVE)
        if (isQueued) await store.removeItem('k')
        const { state } = servers.googleDrive
        const isWork = /^(POST|PATCH|DELETE|GET files)/
        state.before = (request) => {
          if (!isWork.test(request)) return
          state.before = null
          iCloud.signIn('bob')
          signIn('bob')
        }
        expect(JSON.stringify(await call(store).catch(String)) ?? '').not.toContain('bob')
        expect(state.before).toBeNull()
        const { valuesOf } = service === 'icloudKV' ? iCloud : servers.cloudKit
        expect(valuesOf('bob')).toMatchObject({ k: 'bob', l: 'bob' })

        // Nor is his account taken for one of hers from then on.
        iCloud.signIn(null)
        signIn('alice', DRIVE)
        await store.removeItem('l')
        const queued = store.pendingWrites().filter(e => e.key === 'l')
        expect(queued).toMatchObject([{ provider: service, accountId: 'alice' }])
      }))
    })
  })
})

describe('a queued value of somebody who may be the one that saves over it', () => {
  it('is given up, as it could be older data on top of theirs', async () => {
    const { store, signIn, network, has, used, dropped } = twoServices({ resolve: resolveByModifiedAt() })
    await used('alice', 'bob')
    network(false, DRIVE)
    await store.setItem('k', 'older')
    await wait(5)
    network(true)
    signIn('alice')
    await store.setItem('l', 'alice')
    await wait(5)
    // Bob again. To all appearances it is Alice still, and nobody can say so now.
    signIn('bob', ['cloudKit'])
    network(false)
    await store.setItem('k', 'newer')
    expect(dropped).toMatchObject([{ reason: 'accountChanged', entry: { provider: 'googleDrive', value: 'older' } }])
    network(true)
    signIn('bob')
    await flushed(store)
    expect(await store.getItem('k')).toBe('newer')
    expect(has('alice')).toEqual(both({ k: 'alice', l: 'alice' }))
  })
})

describe('a queued value that somebody else saves over', () => {
  const lost = (value: string) => ({ reason: 'accountChanged', entry: { provider: 'cloudKit', key: 'k', value } })

  it('is reported to the app, as soon as it is known to have been another user\'s', async () => {
    type Setup = ReturnType<typeof twoServices>
    await each<(setup: Setup) => Promise<void>>({
      'by a value that gets there': async ({ store, network }) => {
        network(true)
        await store.setItem('k', 'bob')
      },
      'by one that is queued as well': async ({ store, network, dropped }) => {
        await store.setItem('k', 'bob')
        expect(dropped).toEqual([])
        network(true)
        await flushed(store)
      },
      'by one that is discarded before it gets there': async ({ store }) => {
        await store.setItem('k', 'bob')
        expect(store.discardPendingWrites()).toBe(1)
      },
      'by one that gets there though nobody can be named': async ({ store, servers }) => {
        const { state } = servers.cloudKit
        state.before = (path) => {
          state.offline = !path.startsWith('records')
        }
        await store.setItem('k', 'bob')
      },
      'by one that is too large': async ({ store, network }) => {
        network(true)
        await store.setItem('k', 'bob has a lot to say')
      },
      'by a removal': async ({ store, network }) => {
        network(true)
        await store.removeItem('k')
      },
    }, async (save) => {
      for (const isKnown of [true, false]) {
        const setup = twoServices({ tiering: SMALL })
        const { store, signIn, network, used, dropped } = setup
        if (isKnown) await used('bob', 'alice')
        else signIn('alice')
        network(false, ['cloudKit'])
        await store.setItem('k', 'alice')
        await wait(5)
        signIn('bob')
        await save(setup)
        await wait(10)
        expect(dropped.filter(({ reason }) => reason !== 'discarded')).toMatchObject([lost('alice')])
        store.dispose()
      }
    })
  })

  it('is not when it was their own, also from an earlier sign-in', async () => {
    const { store, signIn, network, used, dropped } = twoServices()
    await used('alice')
    network(false, ['cloudKit'])
    for (const isNew of [false, true]) {
      await store.setItem('k', 'first')
      if (isNew) signIn('alice')
      await store.setItem('k', 'second')
    }
    network(true)
    await flushed(store)
    expect([store.pendingWrites(), dropped]).toEqual([[], []])
  })
})

describe('two people who share the account of one service', () => {
  /**
   * Drive has one account for both of them. At iCloud each has their own, and small values. Whether another one
   * there is reported depends on the provider.
   */
  async function family(isReported: boolean, options: Options = {}) {
    const iCloud = fakeSystem('icloudKV')
    const all = twoServices({
      shared: 'googleDrive', tiering: SMALL, ...(isReported ? { first: iCloud.connect } : {}), ...options,
    })
    const signIn = (person: string): void => {
      iCloud.signIn(person)
      all.signIn(person)
    }
    const used = async (...people: string[]): Promise<void> => {
      for (const person of people) {
        signIn(person)
        await all.used(person)
      }
    }
    /** Whether iCloud and Drive can be reached. */
    const network = (atICloud: boolean, atDrive: boolean): void => {
      iCloud.state.offline = !atICloud
      all.network(atICloud, ['cloudKit'])
      all.network(atDrive, DRIVE)
    }
    const signInToICloud = (person: string | null): void => {
      iCloud.signIn(person)
      all.signInTo('cloudKit', person)
    }
    /** Lets somebody do so with the next request to Drive. */
    const joins = (person: string): void => {
      const { state } = all.servers.googleDrive
      state.before = () => {
        state.before = null
        signInToICloud(person)
      }
    }
    /** What each of them has at iCloud, and both at Drive. */
    const now = () => {
      const { valuesOf } = isReported ? iCloud : all.servers.cloudKit
      return [valuesOf('alice').k, valuesOf('bob').k, all.servers.googleDrive.valuesOf('both').k]
    }
    await used('alice', 'bob')
    return { ...all, signIn, signInToICloud, joins, used, network, now }
  }
  type Family = Awaited<ReturnType<typeof family>>
  const LARGE = 'a large value'
  /** What Bob does with the app, before Alice has it again. Gives what of hers he saves over. */
  const SAVES: Record<string, (all: Family) => Promise<string[] | void>> = {
    'that takes the place of a queued one, with nobody named at iCloud': async ({ store, signIn, used, network }) => {
      await used('alice')
      network(false, true)
      await store.setItem('k', 'older')
      signIn('bob')
      await store.setItem('k', LARGE)
      return ['older']
    },
    'that was queued with nobody named at iCloud': async ({ store, signIn, network }) => {
      network(false, false)
      signIn('bob')
      await store.setItem('k', LARGE)
    },
    'that was queued while the other one signed in': async ({ store, network, joins }) => {
      network(true, false)
      joins('alice')
      await store.setItem('k', LARGE)
    },
    'that was queued as the first thing he did, and while the other one signed in': async (all) => {
      const { store, signIn, used, network, joins } = all
      await used('alice')
      network(true, false)
      signIn('bob')
      joins('alice')
      await store.setItem('k', LARGE)
    },
  }
  const setups = [true, false].flatMap(isReported => (['mirror', 'failover'] as const)
    .map(writeMode => ({ isReported, writeMode })))

  it('keep what they have at the other one, whatever happens to a large value of one of them', async () => {
    await each(SAVES, async (save) => {
      for (const { isReported, writeMode } of setups) {
        const all = await family(isReported, { writeMode })
        const { store, signIn, network, now, dropped } = all
        const replaced = await save(all) ?? []
        signIn('alice')
        network(true, true)
        await flushed(store)
        const [alice, , atDrive] = now()
        expect([isReported, writeMode, alice, atDrive]).toEqual([isReported, writeMode, 'alice', LARGE])
        expect(await store.getItem('k')).toBe('alice')
        expect(dropped.flatMap(({ entry }) => entry.value ?? [])).toEqual(replaced)
        store.dispose()
      }
    })
  })

  it('lose their own older copy there once that value is stored, also when the other one was there since', async () => {
    for (const { isReported, writeMode } of setups) {
      const { store, open, signInToICloud, network, now } = await family(isReported, { writeMode })
      network(true, false)
      await store.setItem('k', LARGE)
      signInToICloud('alice')
      expect(await store.getItem('k')).toBe('alice')
      signInToICloud('bob')
      expect(await store.getItem('k')).toBe(LARGE)
      network(true, true)
      await flushed(store)
      expect(now()).toEqual(['alice', undefined, LARGE])

      // Nor does another run of the app, which knows of both, guess whose that is.
      signInToICloud('alice')
      network(true, false)
      await store.setItem('k', 'another large value')
      store.dispose()
      const next = open()
      network(true, true)
      await flushed(next)
      expect(now()).toEqual(['alice', undefined, 'another large value'])
      next.dispose()
    }
  })

  it('lose that copy later if they are signed out there when the value is stored', async () => {
    for (const { isReported, writeMode } of setups) {
      const { store, signInToICloud, network, now } = await family(isReported, { writeMode })
      network(true, false)
      await store.setItem('k', LARGE)
      signInToICloud(null)
      network(true, true)
      await flushed(store)
      expect(now()).toEqual(['alice', 'bob', LARGE])
      signInToICloud('bob')
      expect(await store.getItem('k')).toBe(LARGE)
      await flushed(store)
      expect(now()).toEqual(['alice', undefined, LARGE])
    }
  })

  it('do not save over what waits for one of them at a service that the app has not got to yet', async () => {
    const { store, open, signIn, network, has, used } = twoServices({ shared: 'cloudKit', writeMode: 'failover' })
    for (const person of ['bob', 'alice']) {
      await used(person)
      await store.getAllItems()
    }
    signIn('alice', DRIVE)
    await store.getItem('k')
    network(false, DRIVE)
    await store.setItem('k', 'hers')
    expect(store.pendingWrites()).toMatchObject([{ provider: 'googleDrive', value: 'hers', accountId: 'alice' }])
    store.dispose()

    const next = open()
    signIn('bob')
    network(true)
    await next.setItem('k', 'his')
    signIn('alice')
    await flushed(next)
    expect([has('both')[0].k, has('alice')[1].k, has('bob')[1].k]).toEqual(['his', 'hers', undefined])
  })
})
