import { CloudSyncError, ErrorCode } from '../errors'
import type { GoogleDriveConfig } from '../internal/googleDriveRest'
import { createGoogleDriveProvider } from '../providers/googleDrive'
import { createCloudStore } from '../store'
import { later } from './device'
import { each, fakeDrives, onOwnClock, serveCloudKit, wait } from './fakes'

/**
 * The token comes from the app, mostly out of a sign-in library. What such a library does offline, or when it is
 * asked twice at once, is not for the app to sort out. Nor may a function of the app that fails or never answers
 * take down what does not depend on it.
 */

onOwnClock()

const { AUTH_EXPIRED, CANCELLED, NETWORK_UNAVAILABLE, NOT_SIGNED_IN, TIMEOUT } = ErrorCode
const MINUTE = 60_000

const rejection = (code: string, message: string): Error => Object.assign(new Error(message), { code })

/** What `getTokens()` of `@react-native-google-signin/google-signin` and others reject with offline. */
const OFFLINE: Record<string, Error> = {
  'google-signin on Android': rejection('getTokens', 'NetworkError'),
  'google-signin on iOS': rejection('-5', 'RNGoogleSignIn: The user canceled the sign in request., '
  + 'Error Domain=org.openid.appauth.general Code=-5 "Connection error making token request: '
  + 'Вероятно, соединение с интернетом прервано." UserInfo={Error Domain=NSURLErrorDomain Code=-1009}'),
  'Google\'s token service being down, on iOS': rejection('-6', 'RNGoogleSignIn: Unknown error in google sign in., '
  + 'Error Domain=org.openid.appauth.general Code=-6 "Non-200 HTTP response (503) making token request."'),
  'react-native-app-auth on iOS': rejection('token_refresh_failed', 'Connection error making token request: ..'),
  'fetch in React Native': new TypeError('Network request failed'),
  'fetch in Chrome': new TypeError('Failed to fetch'),
  'fetch in Safari': new TypeError('Load failed'),
  'fetch in Expo': new Error('fetch failed: The Internet connection appears to be offline.'),
  'axios': rejection('ECONNABORTED', 'timeout of 1000ms exceeded'),
  'OkHttp': new Error('Unable to resolve host "oauth2.googleapis.com": No address associated with hostname'),
  'an app that uses the errors of this package': new CloudSyncError(NETWORK_UNAVAILABLE, 'offline'),
}

/** What they reject with when a new sign-in is needed. */
const SIGNED_OUT: Record<string, Error | undefined> = {
  'nobody signed in': rejection('getTokens', 'getTokens requires a user to be signed in'),
  'a revoked grant, on iOS': rejection('-10', 'RNGoogleSignIn: Unknown error in google sign in., '
  + 'Error Domain=org.openid.appauth.oauth_token Code=-10 "invalid_grant: Token has been expired or revoked."'),
  'a consent to give, on Android': rejection('getTokens', 'NeedRemoteConsent'),
  'a bad password, on Android': rejection('getTokens', 'BadAuthentication'),
  'a locked keychain': new Error('User interaction is not allowed.'),
  'no error at all': undefined,
}

type Answer = Promise<string | null> | string | null

const never = (): Promise<never> => new Promise(() => undefined)
const rejecting = (e?: Error) => (): Answer => Promise.reject(e!)
const throwing = (e: Error) => (): Answer => {
  throw e
}

const outcomeOf = (work: Promise<unknown>): Promise<string> =>
  work.then(() => 'done', (e: { code: string }) => e.code)

function setup(config: Partial<GoogleDriveConfig> = {}) {
  const drives = fakeDrives({ a1: 'alice', a2: 'alice', b1: 'bob' })
  /** How the app answers when it is asked for a token. */
  const app = { ask: (): Answer => 'a1' }
  const onAuthExpired = jest.fn()
  const provider = createGoogleDriveProvider({
    getAccessToken: () => app.ask(), fetchImpl: drives.fetchImpl, onAuthExpired, timeoutMs: 100, ...config,
  })
  const onDropped = jest.fn()
  const store = createCloudStore({ providers: ['googleDrive'], availabilityTtlMs: 0, onDropped })
  store.registerProvider(provider)
  return { drives, app, onAuthExpired, onDropped, provider, store }
}

let logged: jest.SpyInstance
beforeEach(() => {
  logged = jest.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => {
  logged.mockRestore()
})

describe('a sign-in library that has no token', () => {
  it('has the user signed in still when it is the network, so a write waits for the next token', async () => {
    const { drives, app, provider, store } = setup()
    await each(OFFLINE, async (error) => {
      for (const failing of [rejecting, throwing]) {
        app.ask = failing(error)
        expect(await provider.getAccountStatus()).toBe('available')
        expect(await outcomeOf(store.getItem('k'))).toBe(NETWORK_UNAVAILABLE)
      }
    })
    await store.setItem('k', 'v')
    expect(store.pendingWrites()).toMatchObject([{ key: 'k', value: 'v', lastErrorCode: NETWORK_UNAVAILABLE }])
    app.ask = () => 'a2'
    expect(await store.flushOutbox()).toMatchObject({ drained: 1, remaining: 0 })
    expect(drives.valuesOf('alice')).toEqual({ k: 'v' })
  })

  it('has nobody signed in when it is not the network, or when the app says so', async () => {
    const offline = rejecting(OFFLINE['google-signin on Android'])
    const signedOut = [...Object.values(SIGNED_OUT).map(rejecting), throwing(new Error()), () => null, () => '']
    for (const ask of [...signedOut, offline]) {
      const { app, provider, store } = setup(ask === offline ? { getAccountId: () => null } : {})
      app.ask = ask
      expect(await provider.isAvailable()).toBe(false)
      expect(await provider.getAccountStatus()).toBe('noAccount')
      expect(await outcomeOf(store.setItem('k', 'v'))).toBe(NOT_SIGNED_IN)
      if (ask !== offline) expect(await outcomeOf(provider.setItem('k', 'v'))).toBe(NOT_SIGNED_IN)
    }
  })

  it('leaves what is queued alone, also when it had one a moment ago', async () => {
    const { drives, app, onDropped, store } = setup({ getAccountId: () => 'alice' })
    drives.state.offline = true
    await store.setItem('k', 'v')
    drives.state.offline = false
    let questions = 0
    app.ask = () => {
      questions += 1
      return questions === 1 ? 'a1' : Promise.reject(SIGNED_OUT['a revoked grant, on iOS']!)
    }
    await store.flushOutbox()
    expect(questions).toBeGreaterThan(1)
    expect(store.pendingWrites()).toMatchObject([{ key: 'k', attempts: 0, lastErrorCode: NOT_SIGNED_IN }])
    expect(onDropped).not.toHaveBeenCalled()
  })
})

describe('a sign-in library that takes one question at a time', () => {
  const REPLACED = rejection('ASYNC_OP_IN_PROGRESS', 'Warning: previous promise did not settle and was overwritten.')

  /** Google's on Android: it holds one promise, and a second call rejects the first. See its `PromiseWrapper.java`. */
  function android() {
    const state = { replaced: 0 }
    let pending: { resolve: (token: string) => void; reject: (e: Error) => void } | null = null
    const getTokens = (): Promise<string> => new Promise((resolve, reject) => {
      if (pending != null) state.replaced += 1
      pending?.reject(REPLACED)
      pending = { resolve, reject }
      setTimeout(() => {
        pending?.resolve('a1')
        pending = null
      }, 5)
    })
    return { state, getTokens }
  }

  it('is not asked twice at once', async () => {
    const KEYS = Array.from({ length: 20 }, (_, i) => `k${i}`)
    for (const through of ['provider', 'store'] as const) {
      const { drives, app, ...all } = setup()
      const { state, getTokens } = android()
      app.ask = getTokens
      await Promise.all(KEYS.map(k => all[through].setItem(k, `of ${k}`)))
      expect(await Promise.all(KEYS.map(k => all[through].getItem(k)))).toEqual(KEYS.map(k => `of ${k}`))
      expect(Object.keys(drives.valuesOf('alice'))).toHaveLength(20)
      expect(state.replaced).toBe(0)
    }
  })

  it('is asked again when the app asked it in between, but not for ever', async () => {
    const { app, provider } = setup({ timeoutMs: 1000 })
    const { state, getTokens } = android()
    app.ask = getTokens
    const read = provider.getItem('k')
    await wait(1)
    // The app needs a token for a server of its own. It gets one, as the next question waits for that.
    const own = getTokens()
    expect(await outcomeOf(read)).toBe('done')
    expect(await own).toBe('a1')
    expect(state.replaced).toBe(1)

    app.ask = jest.fn(rejecting(REPLACED))
    expect(await outcomeOf(provider.getItem('k'))).toBe(ErrorCode.ACCOUNT_UNDETERMINED)
    expect(app.ask).toHaveBeenCalledTimes(5)
    // Somebody is signed in all the same.
    expect(await provider.isAvailable()).toBe(true)
  })

  it('has its answer used for the user it is about and no other', async () => {
    const { drives, app, provider } = setup()
    const alices = outcomeOf(provider.setItem('k', 'of alice'))
    app.ask = () => 'b1'
    const bobs = outcomeOf(provider.setItem('k', 'of bob'))
    // Hers was still to be sent.
    expect([await alices, await bobs]).toEqual([CANCELLED, 'done'])

    const start = (token: string) => {
      app.ask = () => wait(20).then(() => token)
      const { getAccountId } = provider.forCurrentAccount!()
      return [outcomeOf(provider.setItem('k', 'late')), getAccountId!().catch(() => null)] as const
    }
    const hers = start('a1')
    await wait(5)
    // These get the answer to the question asked for her.
    const his = start('b1')
    expect([await hers[0], await his[0]]).toEqual([CANCELLED, CANCELLED])
    expect(await hers[1]).toBe('alice')
    expect(await his[1]).not.toBe('alice')
    expect(drives.valuesOf('alice')).toEqual({})
    expect(drives.valuesOf('bob')).toEqual({ k: 'of bob' })
  })
})

describe('a token that Drive refuses', () => {
  it('is told to the app once, however many requests meet it and for however long', async () => {
    const onAuthExpired = jest.fn(() => wait(60))
    const { drives, app, provider } = setup({ onAuthExpired, timeoutMs: 300 * MINUTE })
    app.ask = () => 'revoked'
    // One request is on its way for hours.
    drives.state.before = call => call === 'GET about' ? wait(100 * MINUTE) : undefined
    const slow = provider.getQuota!().then(() => 'done', (e: CloudSyncError) => e.code)
    const codes: string[] = []
    for (const work of [provider.getItem('k'), provider.getAllKeys()])
      work.catch((e: CloudSyncError) => codes.push(e.code))
    await wait(50)
    // The one that told the app waits for what it does about it, the other does not.
    expect(codes).toEqual([AUTH_EXPIRED])
    await wait(50)
    expect(codes).toEqual([AUTH_EXPIRED, AUTH_EXPIRED])
    for (const minutes of [0.5, 1, 10, 120]) {
      await wait(minutes * MINUTE)
      expect(await outcomeOf(provider.getItem('k'))).toBe(AUTH_EXPIRED)
    }
    expect(await slow).toBe(AUTH_EXPIRED)
    expect(onAuthExpired).toHaveBeenCalledTimes(1)
  })

  it('fails its request also when the app cannot handle that', async () => {
    const failure = new Error('no window to show it in')
    // A prompt that nobody answers has not failed.
    for (const onAuthExpired of [never, () => Promise.reject(failure)]) {
      const { app, provider } = setup({ onAuthExpired })
      app.ask = () => 'revoked'
      for (let i = 0; i < 2; i += 1) expect(await outcomeOf(provider.getItem('k'))).toBe(AUTH_EXPIRED)
      expect(logged.mock.calls)
        .toEqual(onAuthExpired === never ? [] : [['[RNCloudSync] onAuthExpired threw.', failure]])
    }
  })

  it('is told by whichever request meets it, and again when it is another one or has come back', async () => {
    const { drives, app, onAuthExpired, provider } = setup()
    // The other request fails for a reason of its own.
    drives.state.answer = (call, through) => call === 'GET files' ? drives.reply({}, 500) : through()
    app.ask = () => 'revoked'
    const read = provider.getItem('k')
    expect(await provider.getAccountId!()).toBeNull()
    expect(await outcomeOf(read)).toBe(ErrorCode.RATE_LIMITED)
    expect(onAuthExpired).toHaveBeenCalledTimes(1)

    drives.state.answer = null
    for (const [token, times] of [['revoked too', 2], ['a1', 2], ['revoked too', 3]] as const) {
      app.ask = () => token
      expect(await outcomeOf(provider.getItem('k'))).toBe(token === 'a1' ? 'done' : AUTH_EXPIRED)
      expect(onAuthExpired).toHaveBeenCalledTimes(times)
    }
  })

  it('is no matter for the app once it has another one', async () => {
    const { drives, app, onAuthExpired, provider } = setup()
    app.ask = () => 'revoked'
    const first = provider.getAllKeys()
    app.ask = () => 'revoked too'
    const second = provider.getItem('k')
    expect(await Promise.all([first, second].map(outcomeOf))).toEqual([AUTH_EXPIRED, AUTH_EXPIRED])
    // Of the second one.
    expect(onAuthExpired).toHaveBeenCalledTimes(1)

    onAuthExpired.mockClear()
    app.ask = () => 'revoked long ago'
    drives.state.before = (_, token) => token === 'revoked long ago' ? wait(50) : undefined
    const late = provider.getAllKeys()
    await wait(5)
    app.ask = () => 'a1'
    expect(await outcomeOf(late)).toBe(AUTH_EXPIRED)
    expect(onAuthExpired).not.toHaveBeenCalled()
    expect(await provider.isAvailable()).toBe(true)
  })

  it('is as good as none for five minutes, or until it gets a request through', async () => {
    const { drives, app, onAuthExpired, provider } = setup()
    const isThere = async (): Promise<boolean> => {
      const isAvailable = await provider.isAvailable()
      expect(await provider.getAccountStatus()).toBe(isAvailable ? 'available' : 'noAccount')
      return isAvailable
    }
    expect(await isThere()).toBe(true)
    drives.state.answer = () => drives.reply({}, 401)
    for (let i = 0; i < 2; i += 1) {
      expect(await outcomeOf(provider.getItem('k'))).toBe(AUTH_EXPIRED)
      await wait(5 * MINUTE - 100)
      expect(await isThere()).toBe(false)
      await wait(100)
      // It may have been a mistake.
      expect(await isThere()).toBe(true)
    }
    // Or it does not work all the time. The app has heard of it.
    for (const works of [false, true, false]) {
      drives.state.answer = works ? null : () => drives.reply({}, 401)
      expect(await outcomeOf(provider.getItem('k'))).toBe(works ? 'done' : AUTH_EXPIRED)
      expect(await isThere()).toBe(works)
    }
    // With the clock of the device set back nobody knows how long that was ago.
    expect(await later(-MINUTE, isThere)).toBe(true)
    expect(onAuthExpired).toHaveBeenCalledTimes(1)

    // Other requests may get through with one that lacks a permission. The app hears of that once as well.
    app.ask = () => 'a2'
    onAuthExpired.mockClear()
    drives.state.answer = () => drives.reply({ error: { errors: [{ reason: 'insufficientPermissions' }] } }, 403)
    for (let i = 0; i < 2; i += 1) expect(await outcomeOf(provider.getItem('k'))).toBe(AUTH_EXPIRED)
    expect(onAuthExpired).toHaveBeenCalledTimes(1)
    expect(await isThere()).toBe(true)
  })

  it('leaves what is queued to the next one of the same user', async () => {
    await each<{ user?: { id: string }; next: string }>({
      'the app says who that is': { user: { id: 'alice' }, next: 'a2' },
      'the app says that it is another one': { user: { id: 'alice' }, next: 'b1' },
      'Drive says who it is': { next: 'a2' },
    }, async ({ user, next }) => {
      const { drives, app, onAuthExpired, onDropped, store } = setup(user && { getAccountId: () => user.id })
      const KEYS = ['a', 'b', 'c', 'd']
      drives.state.offline = true
      for (const k of KEYS) await store.setItem(k, 'v')
      drives.state.offline = false
      app.ask = () => 'revoked'
      // Where nobody but Drive says whose the token is, it is not used for more than asking that.
      const tries = (): number =>
        drives.calls.filter(c => c.token === 'revoked' && (c.call === 'GET about') === (user == null)).length
      await store.flushOutbox()
      // The first one shows that it is refused, so the others are not tried.
      expect(tries()).toBe(1)
      for (let minute = 0; minute < 60; minute += 1) {
        await wait(MINUTE)
        await store.flushOutbox()
      }
      // It may have been a mistake, so there is a try every five minutes.
      expect(tries()).toBeGreaterThan(1)
      expect(tries()).toBeLessThanOrEqual(1 + 60 / 5)
      expect(onAuthExpired).toHaveBeenCalledTimes(1)
      expect(store.pendingWrites()).toMatchObject(KEYS.map(key =>
        ({ key, attempts: 0, lastErrorCode: user == null ? NETWORK_UNAVAILABLE : AUTH_EXPIRED })))

      app.ask = () => next
      if (user != null && next === 'b1') user.id = 'bob'
      await store.flushOutbox()
      const isSame = next === 'a2'
      expect(store.pendingWrites()).toEqual([])
      expect(Object.keys(drives.valuesOf('alice'))).toEqual(isSame ? KEYS : [])
      expect(drives.valuesOf('bob')).toEqual({})
      expect(onDropped.mock.calls).toMatchObject(isSame
        ? []
        : KEYS.map(key => [{ reason: 'accountChanged', entry: { key } }]))
    })
  })
})

it('who is signed in is what the app says, or else what Drive says, asked once for each token', async () => {
  const user: { id: string | null } = { id: null }
  const told = setup({ getAccountId: () => user.id })
  // That takes no token.
  told.app.ask = () => null
  for (const [id, account] of [['google-1', 'google-1'], ['google-2', 'google-2'], ['', null], [null, null]]) {
    user.id = id
    expect(await told.provider.getAccountId!()).toBe(account)
  }
  expect(told.drives.calls).toEqual([])

  const { drives, app, provider } = setup()
  const ask = (): Promise<string | null> => provider.getAccountId!()
  expect(await Promise.all([ask(), ask()])).toEqual(['alice', 'alice'])
  expect(await ask()).toBe('alice')
  app.ask = () => 'b1'
  expect(await ask()).toBe('bob')
  expect(drives.calls.map(c => c.call)).toEqual(['GET about', 'GET about'])
})

describe('a function of the app that never answers', () => {
  it('is waited for as long as a request to Drive', async () => {
    const { app, provider, store } = setup()
    app.ask = never
    await store.setItem('k', 'v')
    expect(store.pendingWrites()).toMatchObject([{ key: 'k', lastErrorCode: TIMEOUT }])
    expect(await outcomeOf(setup({ getAccountId: never }).provider.getAccountId!())).toBe(TIMEOUT)
    app.ask = () => 'a1'
    expect(await store.flushOutbox()).toMatchObject({ drained: 1, remaining: 0 })
    expect(await provider.getItem('k')).toBe('v')
  })

  it('does not stop CloudKit over REST, where requests wait for one another', async () => {
    const app: { ask: () => Answer } = { ask: () => 'refused' }
    const { client } = serveCloudKit(({ token }, nth) => token === 'refused'
      ? { status: 421, json: { serverErrorCode: 'AUTHENTICATION_REQUIRED' } }
      : { headers: { 'X-Apple-CloudKit-Web-Auth-Token': `next${nth}` } }, {
      getAuthToken: () => app.ask(), onAuthExpired: never, onAuthTokenChanged: never, timeoutMs: 100,
    })
    expect(await outcomeOf(client.getRecord('k'))).toBe(AUTH_EXPIRED)
    expect(logged).not.toHaveBeenCalled()
    app.ask = never
    expect(await outcomeOf(client.getRecord('k'))).toBe(TIMEOUT)
    app.ask = () => 'good'
    for (let i = 0; i < 2; i += 1) expect(await outcomeOf(client.getRecord('k'))).toBe('done')
    const { client: other } = serveCloudKit(undefined, { getAccountId: never, timeoutMs: 100 })
    expect(await outcomeOf(other.getAccountId())).toBe(TIMEOUT)
  })
})
