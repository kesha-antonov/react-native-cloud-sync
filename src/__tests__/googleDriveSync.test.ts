import { __resetConfig, configureGoogleDrive } from '../config'
import type { GoogleDriveConfig } from '../internal/googleDriveRest'
import { createGoogleDriveProvider, googleDrive } from '../providers/googleDrive'
import type { RemoteChangeEvent } from '../types'
import { each, fakeDrives, native, onOwnClock, wait } from './fakes'

/** What other devices change in Google Drive. It tells no app by itself, so it is asked at an interval. */

onOwnClock()

const INTERVAL = 1000
const pass = (ms = INTERVAL): Promise<void> => wait(ms)

function setup(config: Partial<GoogleDriveConfig> = {}) {
  const drives = fakeDrives({ a1: 'alice', a2: 'alice', b1: 'bob' })
  const app = { token: 'a1' }
  const provider = createGoogleDriveProvider({
    getAccessToken: () => app.token, fetchImpl: drives.fetchImpl, changePollIntervalMs: INTERVAL, ...config,
  })
  const events: RemoteChangeEvent[] = []
  /** Listens. The moment it takes puts one whole poll into every interval that passes after it. */
  const watch = async (): Promise<() => void> => {
    const stop = provider.onRemoteChange!(e => events.push(e))
    await wait(10)
    return stop
  }
  /** The keys reported, and what was asked of Drive, both since the last time. */
  const news = (): string[] => events.splice(0).flatMap(e => e.keys)
  const asked = (): string[] => drives.calls.splice(0).map(c => c.call).sort()
  return { drives, app, provider, events, watch, news, asked }
}

afterEach(() => {
  native.setAppState('active')
  __resetConfig()
  jest.restoreAllMocks()
})

it('what other devices write and delete is reported once, and nothing of what this one does', async () => {
  const { drives, provider, events, watch } = setup()
  const [known, binned, old] = ['known', 'binned', 'old', 'mine'].map(name => drives.seed('alice', name, '1'))
  await provider.getItem('known')
  await watch()
  // Drive lists a write long before its answer is here. And a removal that failed is none.
  drives.state.answer = (call, through) => {
    const answer = call === `DELETE ${old.id}` ? drives.reply({}, 503) : through()
    return call.startsWith('GET') ? answer : wait(2 * INTERVAL).then(() => answer)
  }
  await provider.multiSet!([['mine', '2'], ['made', '1'], ['gone', '1']])
  await provider.removeItem('gone')
  await provider.removeItem('old').catch(() => undefined)
  drives.seed('alice', 'new', '1')
  drives.put('alice', old.id, 'old', '2')
  Object.assign(drives.put('alice', binned.id, 'binned', '1'), { trashed: true })
  // Drive does not say what the name of this one was.
  drives.remove('alice', known.id)
  await wait(3 * INTERVAL)
  expect(events)
    .toEqual([{ keys: ['new', 'old', 'binned', 'known'], reason: 'serverChange', provider: 'googleDrive' }])
})

it('a file of the same name from another device is reported, and read from then on', async () => {
  const { drives, provider, watch, news, asked } = setup()
  await watch()
  await provider.setItem('k', 'mine')
  const mine = drives.fileOf('alice', 'k')
  const theirs = drives.seed('alice', 'k', 'theirs')
  // Every file counts its own versions, so this does not make it the one written here.
  theirs.version = mine.version
  await pass()
  expect(news()).toEqual(['k'])
  expect(await provider.getItem('k')).toBe('theirs')

  // It is not the file in use that goes, so there is no need to look for that again.
  drives.remove('alice', mine.id)
  await pass()
  expect(news()).toEqual(['k'])
  asked()
  expect(await provider.multiGet!(['k'])).toEqual(['theirs'])
  expect(asked()).toEqual([`GET ${theirs.id}`])
})

it('a file that is being removed here is not reported when Drive lists it before that is done', async () => {
  const { drives, provider, watch, news } = setup()
  await watch()
  await provider.setItem('k', '1')
  drives.state.before = call => call === 'GET files' ? wait(2 * INTERVAL) : undefined
  const removal = provider.removeItem('k')
  await wait(4 * INTERVAL)
  await removal
  expect(news()).toEqual([])
})

it('nothing is lost when only some of the changes arrive', async () => {
  const { drives, provider, watch, news, asked } = setup()
  const { id } = drives.seed('alice', 'k', '1')
  await provider.getItem('k')
  await watch()
  drives.remove('alice', id)
  drives.seed('alice', 'new', '1')
  drives.state.pageSize = 1
  let pages = 0
  drives.state.answer = (_, through) => {
    pages += 1
    return pages === 2 ? drives.reply({}, 503) : through()
  }
  asked()
  await pass()
  expect(news()).toEqual([])
  await pass()
  expect(news()).toEqual(['k', 'new'])
  expect(asked()).toEqual(Array(4).fill('GET changes'))
})

it('Drive is asked while somebody listens, once at a time', async () => {
  const { drives, provider, watch, news, asked } = setup()
  provider.clearCaches!()
  await pass()
  expect(asked()).toEqual([])
  const stopFirst = await watch()
  const stopLast = provider.onRemoteChange!(() => undefined)
  // Where to start from is asked at once: what changes before the first poll is news as well.
  expect(asked()).toEqual(['GET about', 'GET startPageToken'])
  drives.seed('alice', 'k', '1')
  drives.state.before = () => wait(2.5 * INTERVAL)
  await wait(3 * INTERVAL)
  expect(asked()).toEqual(['GET changes'])
  await wait(INTERVAL / 2)
  expect(news()).toEqual(['k'])

  stopFirst()
  await pass()
  expect(asked()).toEqual(['GET changes'])
  // The last one goes while Drive is still to answer.
  stopLast()
  await wait(5 * INTERVAL)
  expect(asked()).toEqual([])
})

it('nothing is asked in the background, and what happened meanwhile is reported afterwards', async () => {
  const { drives, watch, news, asked } = setup()
  await watch()
  native.setAppState('background')
  drives.seed('alice', 'k', '1')
  asked()
  await wait(3 * INTERVAL)
  expect(asked()).toEqual([])
  native.setAppState('active')
  await pass()
  expect(news()).toEqual(['k'])
})

it('nothing is asked with a token that Drive refused, and the app hears of it once', async () => {
  const onAuthExpired = jest.fn()
  const { drives, app, watch, news, asked } = setup({ onAuthExpired })
  app.token = 'revoked'
  await watch()
  await wait(5 * INTERVAL)
  expect(asked()).toEqual(['GET about', 'GET startPageToken'])
  expect(onAuthExpired).toHaveBeenCalledTimes(1)
  app.token = 'a1'
  await pass()
  drives.seed('alice', 'k', '1')
  await pass()
  expect(news()).toEqual(['k'])
})

it('another user is reported once that is certain, and gets changes of their own', async () => {
  await each({ 'the first one known at once': false, 'known later': true }, async (late) => {
    const { drives, app, events, watch, asked } = setup()
    // Further on than Bob's changes are, so going on from here would leave some out.
    for (const name of ['x', 'y', 'z']) drives.seed('alice', name, '1')
    drives.state.namesNobody = late
    await watch()
    drives.state.namesNobody = false
    // The same user with a new token.
    if (late) app.token = 'a2'
    if (late) await pass()

    drives.state.namesNobody = true
    app.token = 'b1'
    asked()
    await wait(2 * INTERVAL)
    expect(asked()).toEqual(['GET about', 'GET about'])
    expect(events).toEqual([])

    drives.state.namesNobody = false
    await pass()
    // Everything on the screen may be the last one's.
    expect(events).toEqual([{ keys: [], reason: 'accountChange', provider: 'googleDrive' }])
    drives.seed('bob', 'k', '1')
    await pass()
    expect(events.slice(1)).toEqual([{ keys: ['k'], reason: 'serverChange', provider: 'googleDrive' }])
  })
})

it('cleared caches are a new start for those who listen, also during a poll', async () => {
  const { drives, app, provider, watch, news, asked } = setup()
  /** The app does so while this call is on its way, for the user of the next token. */
  const clearDuring = (during: string, token: string): void => {
    drives.state.before = (call) => {
      if (call !== during) return
      drives.state.before = null
      app.token = token
      provider.clearCaches!()
    }
  }
  drives.seed('alice', 'k', 'old')
  await provider.getItem('k')
  clearDuring('GET startPageToken', 'a1')
  await watch()
  expect(asked().filter(call => call === 'GET startPageToken')).toHaveLength(2)
  drives.seed('alice', 'k', 'new')
  expect(await provider.getItem('k')).toBe('new')

  // What was on its way is not for the next user, and neither is the place it has got to. Bob is further on.
  for (const name of ['x', 'y', 'z']) drives.seed('bob', name, '1')
  clearDuring('GET changes', 'b1')
  await pass()
  drives.seed('bob', 'b', '1')
  await pass()
  expect(news()).toEqual(['b'])
})

it('a listener may be there before the app is configured, and stays when that is done anew', async () => {
  expect(await googleDrive.getAccountStatus()).toBe('noAccount')
  expect(await googleDrive.getAccountId!()).toBeNull()
  const news: string[][] = []
  const stop = googleDrive.onRemoteChange!(e => news.push(e.keys))
  googleDrive.clearCaches!()
  await wait(31_000)

  const drives = fakeDrives({ a1: 'alice', b1: 'bob' })
  const configure = (token: string): void =>
    configureGoogleDrive({ getAccessToken: () => token, fetchImpl: drives.fetchImpl })
  configure('a1')
  // Every 30 seconds, unless the app says otherwise.
  await wait(30_000)
  drives.seed('alice', 'k', '1')
  await wait(28_000)
  expect(news).toEqual([])
  await wait(2_000)
  expect(news).toEqual([['k']])

  configure('b1')
  await wait(30_000)
  drives.seed('bob', 'b', '1')
  await wait(30_000)
  expect(news).toEqual([['k'], ['b']])
  stop()
})

it('a listener that throws does not keep the others from hearing of it', async () => {
  const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined)
  const failure = new Error('in the app')
  const { drives, provider, watch, news } = setup()
  provider.onRemoteChange!(() => {
    throw failure
  })
  await watch()
  drives.seed('alice', 'k', '1')
  await pass()
  expect(news()).toEqual(['k'])
  expect(logged.mock.calls).toEqual([['[RNCloudSync] An onRemoteChange listener threw.', failure]])
})
