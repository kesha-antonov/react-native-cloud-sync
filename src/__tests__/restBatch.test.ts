import { ErrorCode } from '../errors'
import { createCloudKitProvider } from '../providers/cloudKit'
import { createGoogleDriveProvider } from '../providers/googleDrive'
import { each, failureOf, fakeCloudKits, fakeDrives, onOwnClock, serveCloudKit, tick } from './fakes'

/** What the providers do with keys over the REST interfaces of CloudKit and Google Drive. */

onOwnClock()

const SERVICES = {
  CloudKit: (name?: string) => {
    const server = fakeCloudKits({ t0: 'alice' })
    const provider = createCloudKitProvider({ ...serveCloudKit().config, fetchImpl: server.fetchImpl, name })
    return { ...server, provider }
  },
  Drive: (name?: string) => {
    const server = fakeDrives({ t0: 'alice' })
    const provider = createGoogleDriveProvider({ getAccessToken: () => 't0', fetchImpl: server.fetchImpl, name })
    return { ...server, provider }
  },
}

it('one key or many are read, in the order asked for and with their times, written, listed and removed', async () => {
  await each(SERVICES, async (start) => {
    const { provider, calls, seed, valuesOf } = start()
    // One a second after the other.
    const since = tick()
    for (const [key, value] of Object.entries({ a: '1', b: '2' })) seed('alice', key, value)
    const [a, b] = [{ value: '1', modifiedAt: since + 1000 }, { value: '2', modifiedAt: since + 2000 }]
    expect([await provider.getItem('a'), await provider.getItem('none')]).toEqual(['1', null])
    expect(await provider.getItemWithMeta!('b')).toMatchObject(b)
    const keys = ['b', 'none', 'a', 'b']
    expect(await provider.multiGet!(keys)).toEqual(['2', null, '1', '2'])
    expect(await provider.multiGetWithMeta!(keys)).toMatchObject([b, null, a, b])

    await provider.multiSet!([['b', 'new'], ['c', '3'], ['d', '4']])
    await provider.setItem('e', '5')
    expect(await provider.getAllKeys()).toEqual(['a', 'b', 'c', 'd', 'e'])
    await provider.multiRemove!(['a', 'none', 'c'])
    await provider.removeItem('d')
    expect(valuesOf('alice')).toEqual({ b: 'new', e: '5' })

    calls.length = 0
    await provider.multiSet!([])
    await provider.multiRemove!([])
    expect([await provider.multiGet!([]), await provider.multiGetWithMeta!([])]).toEqual([[], []])
    expect(calls).toEqual([])
  })
})

it('a file that is deleted or replaced after it was listed does not fail the others', async () => {
  const { provider, state, seed, remove } = SERVICES.Drive()
  const ids = ['a', 'b', 'c'].map(name => seed('alice', name, 'old').id)
  state.before = (call) => {
    if (call !== `GET ${ids[0]}` && call !== `GET ${ids[1]}`) return
    remove('alice', call.replace('GET ', ''))
    if (call.endsWith(ids[1])) seed('alice', 'b', 'new')
  }
  const items = await provider.multiGetWithMeta!(['a', 'b', 'c'])
  expect(items.map(item => item?.value)).toEqual([undefined, 'new', 'old'])
})

it('a second container or account has the name the app gives it, also in its errors', async () => {
  await each(SERVICES, async (start) => {
    const { provider, state } = start('second')
    expect([provider.name, provider.forCurrentAccount!().name]).toEqual(['second', 'second'])
    state.full = true
    const full = { code: ErrorCode.QUOTA_EXCEEDED, provider: 'second' }
    expect(await failureOf(provider.setItem('a', '1'))).toMatchObject(full)
    expect(await failureOf(provider.multiSet!([['a', '1'], ['b', '2']])))
      .toMatchObject({ ...full, failures: ['a', 'b'].map(key => ({ key, error: full })) })
  })
})

it('an account without a limit is not said to have no space', async () => {
  const { provider, state, reply } = SERVICES.Drive()
  state.answer = () => reply({ storageQuota: { usage: '10' } })
  expect(await provider.getQuota!()).toEqual({ usedBytes: 10, totalBytes: undefined, provider: 'googleDrive' })
})
