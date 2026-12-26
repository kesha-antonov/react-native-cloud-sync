import { type CloudSyncError, ErrorCode, isRetryable } from '../errors'
import { areOfOneSignIn } from '../internal/accountViews'
import type { GoogleDriveConfig } from '../internal/googleDriveRest'
import { createCloudKitProvider } from '../providers/cloudKit'
import { createGoogleDriveProvider } from '../providers/googleDrive'
import { createCloudStore } from '../store'
import type { CloudProvider } from '../types'
import { each, failureOf, fakeCloudKits, fakeDrives, onOwnClock, wait } from './fakes'

/**
 * An operation belongs to the user who was signed in when it was called. Over
 * REST the app hands over a token for each request, and may hand over another
 * user's at any moment. Whatever is under way then must not go on with it, or
 * one user's data would end up in the other's storage.
 */

onOwnClock()

const { ACCOUNT_UNDETERMINED, CANCELLED } = ErrorCode
const OWNERS = { a1: 'alice', a2: 'alice', b1: 'bob' }
const KEYS = Array.from({ length: 250 }, (_, i) => `k${i}`)

/** Each provider with its server, for an app where Alice is signed in. */
const SERVICES = {
  CloudKit: () => {
    const app = { token: 'a1' }
    const server = fakeCloudKits(OWNERS)
    const provider = createCloudKitProvider({
      containerIdentifier: 'iCloud.test', apiToken: 'api', environment: 'development',
      getAuthToken: () => app.token, fetchImpl: server.fetchImpl,
    })
    const sentWith = (token: string): string[] => server.calls.filter(c => c.token === token).map(c => c.path)
    return { ...server, app, provider, sentWith, isWork: /^records/, question: 'users/caller' }
  },
  Drive: (config: Partial<GoogleDriveConfig> = {}) => {
    const app = { token: 'a1' }
    const server = fakeDrives(OWNERS)
    const provider = createGoogleDriveProvider({
      getAccessToken: () => app.token, fetchImpl: server.fetchImpl, ...config,
    })
    const sentWith = (token: string): string[] => server.calls.filter(c => c.token === token).map(c => c.call)
    // Anything but a listing, which comes first.
    return { ...server, app, provider, sentWith, isWork: /^(POST|PATCH|DELETE|GET \w+-)/, question: 'GET about' }
  },
}

const outcome = (work: Promise<unknown>): Promise<string> => work.then(() => 'done', (e: CloudSyncError) => e.code)
const entries = (keys: string[], value: string): [string, string][] => keys.map(key => [key, value])

it('a batch ends when another user signs in, and names what has not been done', async () => {
  const batches: Record<string, (provider: CloudProvider) => Promise<unknown>> = {
    writes: p => p.multiSet!(entries(KEYS, 'new')),
    reads: p => p.multiGet!(KEYS),
    removals: p => p.multiRemove!(KEYS),
  }
  for (const [what, run] of Object.entries(batches))
    await each(SERVICES, async (start) => {
      const { app, provider, state, seed, valuesOf, sentWith, isWork, question } = start()
      for (const user of ['alice', 'bob']) for (const key of KEYS) seed(user, key, user)
      // As a store does alongside its first write.
      expect(await provider.getAccountId!()).toBe('alice')
      state.before = (call: string) => {
        if (isWork.test(call)) app.token = 'b1'
      }
      const error = await failureOf(run(provider))
      expect(error.code).toBe(CANCELLED)
      if (what !== 'reads') {
        const done = KEYS.filter(key => valuesOf('alice')[key] !== 'alice')
        expect(done.length).toBeGreaterThan(0)
        expect([...done, ...error.failures!.map(f => f.key)].sort()).toEqual([...KEYS].sort())
        expect(error.failures!.every(f => f.error.code === CANCELLED)).toBe(true)
      }
      expect(valuesOf('bob')).toEqual(Object.fromEntries(entries(KEYS, 'bob')))
      // The new token was used to ask whose it is, and once.
      expect(sentWith('b1')).toEqual([question])

      // Nor is anything that was found for the one of use to the other, such as the ids of files.
      expect(await provider.multiGet!(['k0', 'k249'])).toEqual(['bob', 'bob'])
      expect(sentWith('b1').join()).not.toContain('alice')
    })
})

it('a batch goes on under the next token of the same user, as Drive or the app itself tells', async () => {
  for (const isAppAsked of [false, true]) {
    const user = { id: 'alice' }
    const config = isAppAsked ? { getAccountId: () => user.id } : {}
    const { app, provider, state, valuesOf, calls } = SERVICES.Drive(config)
    const asked = (): string[] => calls.filter(c => c.call === 'GET about').map(c => c.token).sort()
    state.before = (call) => {
      if (call === 'POST files') app.token = 'a2'
    }
    await provider.multiSet!(entries(KEYS.slice(0, 10), 'one'))
    expect(valuesOf('alice')).toEqual(Object.fromEntries(entries(KEYS.slice(0, 10), 'one')))
    // Once for each token, however many requests noticed that it is another one.
    expect(asked()).toEqual(isAppAsked ? [] : ['a1', 'a2'])

    state.before = (call) => {
      if (!call.startsWith('PATCH')) return
      app.token = 'b1'
      user.id = 'bob'
    }
    expect(await outcome(provider.multiSet!(entries(KEYS.slice(0, 10), 'two')))).toBe(CANCELLED)
    expect(valuesOf('bob')).toEqual({})
    expect(asked()).toEqual(isAppAsked ? [] : ['a1', 'a2', 'b1'])
  }
})

it('a batch never goes out with a token of somebody who was there for a moment only', async () => {
  const [alice, bob, again] = [{ id: 'alice', token: 'a1' }, { id: 'bob', token: 'b1' }, { id: 'alice', token: 'a2' }]
  let user = alice
  const { provider, state, valuesOf } = SERVICES.Drive({
    getAccessToken: () => {
      const { token } = user
      if (user === bob) user = again
      return token
    },
    // By the time it is asked for the name, Alice is back.
    getAccountId: () => user.id,
  })
  state.before = (call) => {
    if (call === 'POST files' && user === alice) user = bob
  }
  await provider.multiSet!(entries(KEYS.slice(0, 10), 'v'))
  expect(valuesOf('bob')).toEqual({})
  expect(valuesOf('alice')).toEqual(Object.fromEntries(entries(KEYS.slice(0, 10), 'v')))
})

it('a batch does not go on when nobody can tell whose the new token is, and may be tried again', async () => {
  await each(SERVICES, async (start, name) => {
    const cases = [{ token: 'b1', namesNobody: true }]
    // CloudKit's tokens follow from each other. One that does not is of another sign-in, be it by the same user.
    if (name === 'CloudKit') cases.push({ token: 'a2', namesNobody: false })
    for (const { token, namesNobody } of cases) {
      const { app, provider, state, valuesOf, isWork } = start()
      state.namesNobody = namesNobody
      state.before = (call: string) => {
        if (isWork.test(call)) app.token = token
      }
      const error = await failureOf(provider.multiSet!(entries(KEYS, 'v')))
      expect(error.code).toBe(ACCOUNT_UNDETERMINED)
      expect(isRetryable(error)).toBe(true)
      expect(valuesOf('bob')).toEqual({})
    }
  })
})

it('a read over CloudKit is not answered when somebody else has signed in by then', async () => {
  await each<(provider: CloudProvider) => Promise<unknown>>({
    getItem: p => p.getItem('k'),
    getItemWithMeta: p => p.getItemWithMeta!('k'),
    multiGet: p => p.multiGet!(['k']),
    multiGetWithMeta: p => p.multiGetWithMeta!(['k']),
    getAllKeys: p => p.getAllKeys(),
  }, async (read) => {
    const { app, provider, state, seed } = SERVICES.CloudKit()
    seed('alice', 'k', 'v')
    const answer = await read(provider)
    // One who has only signed out is not somebody else.
    for (const [token, namesNobody, outcomeThen] of [
      ['a2', false, answer], ['', false, answer], ['b1', true, ACCOUNT_UNDETERMINED], ['b1', false, CANCELLED],
    ] as const) {
      app.token = 'a1'
      state.namesNobody = false
      expect(await provider.getAccountId!()).toBe('alice')
      state.before = (path) => {
        if (path.startsWith('records')) Object.assign(app, { token })
        state.namesNobody = namesNobody
      }
      expect(await read(provider).catch((e: CloudSyncError) => e.code)).toEqual(outcomeThen)
      state.before = null
    }
  })
})

it('an app is asked for its token once for all the reads that are answered together', async () => {
  const getAuthToken = jest.fn(() => 'a1')
  const { fetchImpl } = fakeCloudKits(OWNERS)
  const provider = createCloudKitProvider({
    containerIdentifier: 'iCloud.test', apiToken: 'api', environment: 'development', getAuthToken, fetchImpl,
  })
  await Promise.all(KEYS.slice(0, 50).map(key => provider.getItem(key)))
  // For each as it is made, for their request, and for whether the answer is still for the one who is there.
  expect(getAuthToken).toHaveBeenCalledTimes(52)
})

it('a write that waits for another one is not sent once somebody else has signed in', async () => {
  await each(SERVICES, async (start) => {
    const { app, provider, state, valuesOf, isWork } = start()
    await provider.getAccountId!()
    let second: Promise<string> | undefined
    state.before = (call: string) => {
      if (second != null || !isWork.test(call)) return
      second = outcome(provider.setItem('k', 'two'))
      app.token = 'b1'
    }
    expect(await outcome(provider.setItem('k', 'one'))).toBe('done')
    expect(await second).toBe(CANCELLED)
    expect(valuesOf('alice')).toEqual({ k: 'one' })
    expect(valuesOf('bob')).toEqual({})
  })
})

it('what two users do in one turn is kept apart', async () => {
  await each(SERVICES, async (start) => {
    const { app, provider, valuesOf } = start()
    await provider.getItem('anything')
    const hers = ['a', 'b'].map(key => outcome(provider.setItem(key, 'alice')))
    app.token = 'b1'
    const his = ['b', 'c'].map(key => outcome(provider.setItem(key, 'bob')))
    expect(await Promise.all(his)).toEqual(['done', 'done'])
    // Too late for hers, unless it was on its way.
    for (const [i, result] of (await Promise.all(hers)).entries())
      expect([result, valuesOf('alice')['ab'[i]]])
        .toEqual(result === 'done' ? ['done', 'alice'] : [CANCELLED, undefined])
    expect(valuesOf('bob')).toEqual({ b: 'bob', c: 'bob' })
  })
})

it('an answer about the user before names nobody, and the next one names who is there', async () => {
  await each(SERVICES, async (start) => {
    const { app, provider, state, calls } = start()
    state.before = () => {
      app.token = 'b1'
    }
    expect(await provider.getAccountId!()).toBeNull()
    expect(await provider.getAccountId!()).toBe('bob')
    expect(calls.map(c => c.token)).toEqual(['a1', 'b1'])
  })
})

it('a view tells whose it is also later, unless its token is refused by then', async () => {
  await each(SERVICES, async (start) => {
    const { app, provider, state } = start()
    const hers = provider.forCurrentAccount!()
    app.token = 'unknown'
    const lost = provider.forCurrentAccount!()
    app.token = 'b1'
    // To be asked again, which is something else than an answer that names nobody.
    state.offline = true
    expect(await outcome(hers.getAccountId!())).toBe(ErrorCode.NETWORK_UNAVAILABLE)
    state.offline = false
    state.namesNobody = true
    expect(await outcome(hers.getAccountId!())).toBe(ErrorCode.RATE_LIMITED)
    expect(await provider.getAccountId!()).toBeNull()
    state.namesNobody = false
    expect(await Promise.all([hers, lost, provider].map(p => p.getAccountId!()))).toEqual(['alice', null, 'bob'])
  })
})

it('a view made while nobody was signed in is nobody\'s, whoever comes later', async () => {
  await each(SERVICES, async (start) => {
    const { app, provider, valuesOf } = start()
    app.token = ''
    const view = provider.forCurrentAccount!()
    app.token = 'a1'
    expect(await view.getAccountId!()).toBeNull()
    for (const work of [view.setItem('k', 'v'), view.getItem('k'), view.removeItem('k')])
      expect(await outcome(work)).toBe(ErrorCode.NOT_SIGNED_IN)
    expect(valuesOf('alice')).toEqual({})
  })
})

/** An app whose sign-in library takes a while to hand over the token of whoever is there when it is asked. */
function slowApp() {
  const user = { token: 'a1' }
  const getAccessToken = async () => {
    const { token } = user
    await wait(5)
    return token
  }
  return { user, ...SERVICES.Drive({ getAccessToken }) }
}

describe('what shares a question that the app was asked before', () => {
  it('is known to be of the same user once the next answer says so', async () => {
    const { provider } = slowApp()
    const [first, second] = [provider.forCurrentAccount!(), provider.forCurrentAccount!()]
    expect(await Promise.all([first, second].map(p => p.getAccountId!()))).toEqual(['alice', 'alice'])
    expect(await areOfOneSignIn(first, second)).toBe(true)
  })

  it('is nobody\'s when somebody else was signing in, also once the one who was there before is back', async () => {
    const { user, provider, valuesOf } = slowApp()
    const hers = provider.forCurrentAccount!()
    user.token = 'b1'
    const his = provider.forCurrentAccount!()
    await wait(15)
    user.token = 'a2'
    expect(await hers.getAccountId!()).toBe('alice')
    expect(await areOfOneSignIn(hers, his)).toBe(false)
    for (const work of [his.getAccountId!(), his.setItem('k', 'bob'), his.getItem('k')])
      expect(await outcome(work)).toBe(CANCELLED)
    await hers.setItem('k', 'alice')
    expect([valuesOf('alice'), valuesOf('bob')]).toEqual([{ k: 'alice' }, {}])
  })

  it('is given up by a store that has it queued, and reported', async () => {
    const { user, provider, state, valuesOf } = slowApp()
    const onDropped = jest.fn()
    const store = createCloudStore({ providers: ['googleDrive'], availabilityTtlMs: 0, onDropped })
    store.registerProvider(provider)
    await store.setItem('k', 'alice')
    state.offline = true
    const read = failureOf(store.getItem('k'))
    user.token = 'b1'
    await Promise.all([read, store.setItem('k', 'bob')])
    user.token = 'a2'
    state.offline = false
    await store.flushOutbox()
    expect(await store.getItem('k')).toBe('alice')
    expect([valuesOf('alice'), store.pendingWrites()]).toEqual([{ k: 'alice' }, []])
    expect(onDropped.mock.calls).toMatchObject([[{ reason: 'accountChanged', entry: { key: 'k', value: 'bob' } }]])
  })
})

it('a store gets a view for the user of the moment, but not past methods the app has replaced', async () => {
  await each(SERVICES, (start) => {
    const { provider } = start()
    expect(provider.forCurrentAccount!()).not.toBe(provider)
    // One that encrypts, for example, and binds what it finds.
    expect({ ...provider }.forCurrentAccount).toBeUndefined()
    const derived = Object.create(provider) as CloudProvider
    expect(derived.forCurrentAccount!()).toBe(derived)
    provider.setItem = () => Promise.resolve()
    expect(provider.forCurrentAccount!()).toBe(provider)
  })
})
