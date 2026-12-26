import { configureCloudKit, __resetConfig } from '../config'
import { type CloudSyncError, ErrorCode } from '../errors'
import { isNobodys } from '../internal/accountViews'
import type { CloudKitRestClient, CloudKitRestConfig } from '../internal/cloudKitRest'
import { cloudKit, createCloudKitProvider } from '../providers/cloudKit'
import { createCloudStore } from '../store'
import { later } from './device'
import { type CloudKitReply, type CloudKitRequest, each, native, onOwnClock, serveCloudKit, wait } from './fakes'

onOwnClock()

/** A session that is over. There are no `records` in it, which is where an error is easily looked for in vain. */
const ENDED: CloudKitReply = {
  status: 421,
  json: { serverErrorCode: 'AUTHENTICATION_REQUIRED', reason: 'request needs authorization', redirectURL: 'https://a' },
}

/** An answer that brings the token for the next request. */
const replaced = (token: string, reply: CloudKitReply = {}): CloudKitReply =>
  ({ ...reply, headers: { 'X-Apple-CloudKit-Web-Auth-Token': token } })
const tokensOf = (requests: CloudKitRequest[]): (string | null)[] => requests.map(({ token }) => token)
const outcome = (work: Promise<unknown>): Promise<string> => work.then(() => 'done', (e: CloudSyncError) => e.code)

afterEach(() => {
  jest.restoreAllMocks()
  native.reset()
  __resetConfig()
})

describe('the web auth token, which each request uses up', () => {
  it('is replaced by the one in the answer, for which the next request waits', async () => {
    let delay = 100
    const onAuthTokenChanged = jest.fn()
    const { client, requests } = serveCloudKit((_, nth) => [
      replaced('t1'),
      // With an error too, and in the older header.
      { status: 429, json: { serverErrorCode: 'THROTTLED' }, headers: { 'X-Apple-CloudKit-Session': 't2' } },
      // It is there before the body, and the body may never be.
      replaced('t3', { text: () => Promise.reject(new TypeError('connection lost')) }),
      replaced('t3'),
    ][nth], {
      // Out of a keychain, which may take longer for one question than for the next.
      getAuthToken: () => {
        if (requests.length > 0) delay -= 5
        return wait(delay).then(() => 't0')
      },
      onAuthTokenChanged,
    })
    expect(await Promise.all(['a', 'b', 'c', 'd', 'e'].map(key => outcome(client.getRecord(key)))))
      .toEqual(['done', ErrorCode.RATE_LIMITED, ErrorCode.NETWORK_UNAVAILABLE, 'done', 'done'])
    expect(tokensOf(requests)).toEqual(['t0', 't1', 't2', 't3', 't3'])
    expect(onAuthTokenChanged.mock.calls).toEqual([['t1'], ['t2'], ['t3']])
  })

  it('is not taken back from an app that has not stored the newest one', async () => {
    let stored = 't0'
    const { client, requests } = serveCloudKit((_, nth) => replaced(`t${nth + 1}`), { getAuthToken: () => stored })
    // It may never store any. That holds within a batch, too, which takes three requests.
    for (let i = 0; i < 57; i += 1) await client.getRecord('a')
    await client.getRecords(Array.from({ length: 450 }, (_, i) => `k${i}`))
    stored = 't55'
    await client.getRecord('a')
    expect(tokensOf(requests)).toEqual(Array.from({ length: 61 }, (_, i) => `t${i}`))
  })

  it('is that of another sign-in as soon as the app has one, also when it goes back to an earlier one', async () => {
    let stored = ''
    const { client, requests } = serveCloudKit((_, nth) => replaced(['a1', 'b1', 'a2'][nth]), {
      getAuthToken: () => stored,
    })
    for (const token of ['a0', 'b0', 'a0']) {
      stored = token
      await client.getRecord('a')
    }
    // The last one is for CloudKit to judge. In its place the second user's would have gone out.
    expect(tokensOf(requests)).toEqual(['a0', 'b0', 'a0'])
  })

  it('and the end of its session are of no interest once the user has signed out, or in again', async () => {
    let stored: string | null = 'a0'
    const app = { onAuthTokenChanged: jest.fn(), onAuthExpired: jest.fn() }
    const meanwhile = [
      () => {
        stored = null
        return replaced('a1')
      },
      () => {
        stored = 'c0'
        return replaced('b1', { status: 421, text: '' })
      },
    ]
    const { client, requests } = serveCloudKit((_, nth) => meanwhile[nth]?.(), { getAuthToken: () => stored, ...app })
    expect(await outcome(client.getRecord('a'))).toBe('done')
    expect(await outcome(client.getRecord('a'))).toBe(ErrorCode.NOT_SIGNED_IN)
    stored = 'b0'
    expect(await outcome(client.getRecord('a'))).toBe(ErrorCode.AUTH_EXPIRED)
    expect(await client.isReachable()).toBe(true)
    expect(tokensOf(requests)).toEqual(['a0', 'b0', 'c0'])
    for (const told of Object.values(app)) expect(told).not.toHaveBeenCalled()
  })

  it('fails no request that has gone through, when the app cannot read or store it', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    const onAuthTokenChanged = jest.fn(() => {
      throw new Error('disk full')
    })
    let isLocked = false
    const { client, requests } = serveCloudKit((_, nth) => {
      // Whether it is still the same sign-in is asked when the answer is in.
      isLocked = nth === 0
      return replaced(`t${nth + 1}`)
    }, {
      getAuthToken: () => {
        if (!isLocked) return 't0'
        isLocked = false
        throw new Error('keychain locked')
      },
      onAuthTokenChanged,
    })
    expect(await outcome(client.getRecord('a'))).toBe('done')
    expect(isLocked).toBe(false)
    expect(onAuthTokenChanged.mock.calls).toEqual([['t1']])
    expect(logged.mock.calls).toEqual([[expect.stringContaining('not saved'), new Error('disk full')]])
    await client.getRecord('a')
    expect(tokensOf(requests)).toEqual(['t0', 't1'])
  })
})

describe('whether somebody is signed in', () => {
  it('is asked of CloudKit at most twice a minute, and being offline does not mean nobody', async () => {
    const state = { isOffline: false }
    const { config, requests } = serveCloudKit(() => {
      if (state.isOffline) throw new TypeError('Network request failed')
    })
    const provider = createCloudKitProvider(config)
    /** The requests it takes to hear, after so long, that somebody is. */
    const costAfter = async (ms: number): Promise<number> => {
      await wait(ms)
      requests.length = 0
      expect(await Promise.all([provider.isAvailable(), provider.isAvailable()])).toEqual([true, true])
      return requests.length
    }
    expect(await costAfter(0)).toBe(1)
    expect(await costAfter(29_999)).toBe(0)
    expect(await costAfter(1)).toBe(1)
    // The store would refuse writes instead of keeping them, were it told otherwise.
    state.isOffline = true
    expect(await costAfter(30_000)).toBe(1)
    expect(await costAfter(29_999)).toBe(0)

    // Every answer tells it as well, until the app says that the account may be another one.
    state.isOffline = false
    await provider.getItem('a')
    expect(await costAfter(29_999)).toBe(0)
    provider.clearCaches!()
    expect(await costAfter(0)).toBe(1)
    // With the clock of the device set back nobody knows how long that was ago.
    expect(await later(-1000, () => costAfter(0))).toBe(1)
  })

  it('is yes when the app cannot get the token for want of a network, unless it says that nobody is', async () => {
    const offline = new TypeError('Network request failed')
    const { NETWORK_UNAVAILABLE, NOT_SIGNED_IN } = ErrorCode
    await each<[failure: Error, says: CloudKitRestConfig['getAccountId'], isThere: boolean, code: string]>({
      'no network': [offline, undefined, true, NETWORK_UNAVAILABLE],
      'no network, and somebody there': [offline, () => 'alice', true, NETWORK_UNAVAILABLE],
      'no network, and nobody there': [offline, () => null, false, NETWORK_UNAVAILABLE],
      'a locked keychain': [new Error('User interaction is not allowed.'), undefined, false, NOT_SIGNED_IN],
    }, async ([failure, getAccountId, isThere, code]) => {
      const getAuthToken = (): never => {
        throw failure
      }
      const provider = createCloudKitProvider(serveCloudKit(undefined, { getAuthToken, getAccountId }).config)
      expect(await provider.isAvailable()).toBe(isThere)
      expect(await provider.getAccountStatus()).toBe(isThere ? 'available' : 'noAccount')
      expect(await outcome(provider.getItem('a'))).toBe(code)
      const store = createCloudStore({ providers: ['cloudKit'] })
      store.registerProvider(provider)
      expect(await outcome(store.setItem('a', 'v'))).toBe(isThere ? 'done' : NOT_SIGNED_IN)
      expect(store.pendingWrites()).toHaveLength(isThere ? 1 : 0)
    })
  })

  it('is about the moment an operation began, whoever has signed in since', async () => {
    let stored: string | null = null
    const { config } = serveCloudKit(({ token }) => (token === 'a0' ? ENDED : undefined), {
      getAuthToken: () => stored,
    })
    const provider = createCloudKitProvider(config)
    const nobody = provider.forCurrentAccount!()
    expect(await isNobodys(nobody)).toBe(true)
    stored = 'a0'
    const alice = provider.forCurrentAccount!()
    expect(await isNobodys(alice)).toBe(false)
    // With a token that is refused there is nobody signed in.
    expect(await outcome(provider.getItem('a'))).toBe(ErrorCode.AUTH_EXPIRED)
    expect(await isNobodys(alice)).toBe(true)
    expect(await isNobodys(provider.forCurrentAccount!())).toBe(true)
    stored = 'b0'
    expect(await isNobodys(provider.forCurrentAccount!())).toBe(false)
    expect(await Promise.all([nobody, alice].map(isNobodys))).toEqual([true, false])
  })

  it('may be over by the time a queued write is sent, which then stays queued', async () => {
    const state = { isOffline: true, questions: 0 }
    const { config } = serveCloudKit(() => {
      if (state.isOffline) throw new TypeError('Network request failed')
    }, {
      getAccountId: () => 'alice',
      getAuthToken: () => {
        state.questions += 1
        return state.isOffline || state.questions === 1 ? 't0' : Promise.reject(new Error('signed out'))
      },
    })
    const onDropped = jest.fn()
    const store = createCloudStore({ providers: ['cloudKit'], availabilityTtlMs: 0, onDropped })
    store.registerProvider(createCloudKitProvider(config))
    await store.setItem('a', 'v')
    Object.assign(state, { isOffline: false, questions: 0 })
    await store.flushOutbox()
    expect(state.questions).toBeGreaterThan(1)
    expect(store.pendingWrites()).toMatchObject([{ key: 'a', attempts: 0, lastErrorCode: ErrorCode.NOT_SIGNED_IN }])
    expect(onDropped).not.toHaveBeenCalled()
  })

  it('is over with a refusal in any shape, of which the app is told', async () => {
    await each<CloudKitReply>({
      'for the request': ENDED,
      'by the status alone': { status: 401, text: '' },
      'for the record': { json: { records: [{ recordName: 'a', serverErrorCode: 'AUTHENTICATION_FAILED' }] } },
    }, async (refusal) => {
      const onAuthExpired = jest.fn()
      const { client, requests } = serveCloudKit(() => refusal, { onAuthExpired })
      expect(await outcome(client.getRecord('a'))).toBe(ErrorCode.AUTH_EXPIRED)
      expect(onAuthExpired).toHaveBeenCalledTimes(1)
      expect(await client.isReachable()).toBe(false)
      expect(requests).toHaveLength(1)
    })

    // A prompt that fails is not what the request has failed with.
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    const failure = new Error('no window to show it in')
    const { client } = serveCloudKit(() => ENDED, { onAuthExpired: () => Promise.reject(failure) })
    expect(await outcome(client.getRecord('a'))).toBe(ErrorCode.AUTH_EXPIRED)
    expect(logged.mock.calls).toEqual([[expect.stringContaining('onAuthExpired'), failure]])
  })

  it('is over when single records are refused, which the app is told once, or not after a new sign-in', async () => {
    await each<(client: CloudKitRestClient) => Promise<unknown>>({
      'read one': client => client.getRecord('a'),
      'read': client => client.getRecords(['a', 'b', 'c']),
      'save one': client => client.saveRecord('a', 'v'),
      'save': client => client.saveRecords([['a', '1'], ['b', '2'], ['c', '3']]),
      'save if unchanged': client => client.saveRecordIfUnchanged('a', 'v', 'tag'),
      'remove one': client => client.deleteRecord('a'),
      'remove': client => client.deleteRecords(['a', 'b', 'c']),
    }, async (act) => {
      for (const next of ['t0', 'u0']) {
        let stored = 't0'
        const onAuthExpired = jest.fn()
        const { client } = serveCloudKit(({ token, names }) => {
          if (token !== 't0') return undefined
          stored = next
          const records = names.map(recordName => ({ recordName, serverErrorCode: 'AUTHENTICATION_FAILED' }))
          return { json: { records } }
        }, { getAuthToken: () => stored, onAuthExpired })
        expect(await outcome(act(client))).toBe(ErrorCode.AUTH_EXPIRED)
        expect(onAuthExpired).toHaveBeenCalledTimes(next === 't0' ? 1 : 0)
        expect(await client.isReachable()).toBe(next === 'u0')
      }
    })
  })

  it('is told once per token, however much is refused, or a prompt would follow the other', async () => {
    let stored = 't0'
    let answer!: () => void
    const onAuthExpired = jest.fn<Promise<void> | void, []>().mockImplementationOnce(() => new Promise((resolve) => {
      answer = resolve
    }))
    const { client, requests } = serveCloudKit(() => ENDED, { getAuthToken: () => stored, onAuthExpired })
    const first = outcome(client.getRecord('a'))
    // The prompt is still open, then answered, then long forgotten.
    expect(await outcome(client.saveRecord('b', 'v'))).toBe(ErrorCode.AUTH_EXPIRED)
    answer()
    expect(await first).toBe(ErrorCode.AUTH_EXPIRED)
    await wait(7_200_000)
    expect(await outcome(client.getRecord('a'))).toBe(ErrorCode.AUTH_EXPIRED)
    expect(requests).toHaveLength(3)
    expect(onAuthExpired).toHaveBeenCalledTimes(1)

    stored = 'u0'
    expect(await outcome(client.getRecord('a'))).toBe(ErrorCode.AUTH_EXPIRED)
    expect(onAuthExpired).toHaveBeenCalledTimes(2)
  })

  it('stays no for five minutes after a refusal, unless the app has another token', async () => {
    let stored: string | null = null
    const { config, requests } = serveCloudKit(({ token }) => (token === 't0' ? ENDED : undefined), {
      getAuthToken: () => stored,
    })
    const provider = createCloudKitProvider(config)
    const seen = async (): Promise<unknown[]> =>
      [await provider.getAccountStatus(), await provider.isAvailable(), requests.length]
    expect(await seen()).toEqual(['noAccount', false, 0])
    stored = 't0'
    expect(await provider.getAccountStatus()).toBe('available')
    expect(await outcome(provider.getItem('a'))).toBe(ErrorCode.AUTH_EXPIRED)
    stored = 'u0'
    expect(await seen()).toEqual(['available', true, 2])

    stored = 't0'
    await wait(299_999)
    expect(await seen()).toEqual(['noAccount', false, 2])
    // Then it is asked, in case that was a mistake. It was not, so the five minutes start again.
    await wait(1)
    expect(await provider.isAvailable()).toBe(false)
    const asked = requests.length
    expect(asked).toBeGreaterThan(2)
    await wait(299_999)
    expect(await seen()).toEqual(['noAccount', false, asked])
    expect(await later(-300_000, () => provider.getAccountStatus())).toBe('available')
  })

  it('is yes when onAuthExpired has signed the user in again', async () => {
    let stored = 'a0'
    const { client, requests } = serveCloudKit(({ token }) => (token === 'a0' ? ENDED : undefined), {
      getAuthToken: () => stored,
      onAuthExpired: () => {
        stored = 'b0'
      },
    })
    expect(await client.isReachable()).toBe(true)
    // That CloudKit does not say who it is does not end the sign-in. That it takes no request about records does.
    expect(tokensOf(requests)).toEqual(['a0', 'a0', 'b0'])
  })
})

describe('who is signed in', () => {
  it('is asked of CloudKit once per sign-in, unless the app says', async () => {
    let stored: string | null = 't0'
    const { client, requests } = serveCloudKit((_, nth) => replaced(`next${nth}`), {
      getAuthToken: () => stored,
      onAuthTokenChanged: (next) => {
        stored = next
      },
    })
    expect(await Promise.all([client.getAccountId(), client.getAccountId()])).toEqual(['_t0', '_t0'])
    await client.getRecord('a')
    // The token is another one by now, the sign-in is not.
    expect(await client.getAccountId()).toBe('_t0')
    expect(tokensOf(requests)).toEqual(['t0', 'next0'])
    stored = 'u0'
    expect(await client.getAccountId()).toBe('_u0')
    stored = null
    expect(await client.getAccountId()).toBeNull()
    expect(requests).toHaveLength(3)

    for (const [said, id] of [['mine', 'mine'], ['', null], [null, null], [undefined, null]] as const) {
      const app = serveCloudKit(undefined, { getAccountId: () => said as string | null })
      expect(await app.client.getAccountId()).toBe(id)
      expect(app.requests).toEqual([])
    }
  })

  it('is not known when CloudKit does not say, which ends no session and is asked again', async () => {
    await each<CloudKitReply | null>({
      'an ended session': ENDED,
      'trouble on their side': { status: 500, json: { userRecordName: '_x' } },
      'a refusal': { json: { serverErrorCode: 'ACCESS_DENIED', userRecordName: '_x' } },
      'no JSON': { text: '<html>' },
      'nobody': { json: {} },
      'an empty name': { json: { userRecordName: '' } },
      'no name at all': { json: { userRecordName: { value: '_x' } } },
      'no connection': null,
    }, async (refusal) => {
      const state = { isWorking: false }
      const onAuthExpired = jest.fn()
      const { client, requests } = serveCloudKit(({ path }) => {
        if (path !== '/users/caller' || state.isWorking) return undefined
        if (refusal == null) throw new TypeError('Network request failed')
        return refusal
      }, { onAuthExpired })
      await client.getRecord('a')
      expect(await client.getAccountId()).toBeNull()
      expect(onAuthExpired).not.toHaveBeenCalled()
      // As the request about the record has found.
      expect(await client.isReachable()).toBe(true)
      expect(requests).toHaveLength(2)
      state.isWorking = true
      expect(await client.getAccountId()).toBe('_t0')
    })
  })
})

describe('the shared provider where CloudKit is not native', () => {
  it('goes through the configured client, and nobody is signed in as long as there is none', async () => {
    native.setPlatform('android')
    const seen = async (): Promise<unknown[]> =>
      [await cloudKit.isAvailable(), await cloudKit.getAccountStatus(), await cloudKit.getAccountId!()]
    expect(await seen()).toEqual([false, 'noAccount', null])
    expect(await outcome(cloudKit.getItem('a'))).toBe(ErrorCode.CONTAINER_MISCONFIGURED)
    expect(cloudKit.forCurrentAccount!()).toBe(cloudKit)
    cloudKit.clearCaches!()

    const { config, requests } = serveCloudKit()
    configureCloudKit(config)
    expect(await seen()).toEqual([true, 'available', '_t0'])
    expect(await cloudKit.getItem('a')).toBeNull()
    expect(cloudKit.forCurrentAccount!()).not.toBe(cloudKit)
    // Nothing reports another sign-in over REST, so the provider does not claim that it will.
    expect(cloudKit.onAccountChange).toBeUndefined()
    // The device does, and there the client that is configured has no part in it.
    for (const os of ['ios', 'macos']) {
      native.setPlatform(os)
      expect(cloudKit.forCurrentAccount!()).toBe(cloudKit)
    }
    native.setPlatform('android')

    requests.length = 0
    cloudKit.clearCaches!()
    expect(await cloudKit.isAvailable()).toBe(true)
    expect(requests).toHaveLength(1)
  })
})
