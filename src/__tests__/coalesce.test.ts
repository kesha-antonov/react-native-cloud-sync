import { batchError, CloudSyncError, ErrorCode } from '../errors'
import { coalesceKeyValue, type CoalesceKeyValueOptions, type KeyValueCalls } from '../internal/coalesce'
import { createCloudKitProvider } from '../providers/cloudKit'
import { createGoogleDriveProvider } from '../providers/googleDrive'
import { createCloudStore } from '../store'
import type { CloudStoreOptions } from '../types'
import { each, fakeCloudKits, fakeDrives, fakeICloud, native, onOwnClock, wait } from './fakes'

/**
 * Calls for single keys share a request: those of one turn, and those that are made while as many
 * requests are on their way as the service takes at once.
 */

onOwnClock()

type Pin = Promise<string>
type Calls = KeyValueCalls<Pin>
type Instead = Record<string, (() => Promise<void>) | undefined>

const bad = new CloudSyncError(ErrorCode.UNKNOWN, 'this one is broken')
const fails = (error: unknown) => () => wait(100).then(() => Promise.reject(error as Error))

/** Notes what it is asked for, and for whom. That takes 100 ms, or what is in `instead` for such a request. */
function gathered(instead: Instead = {}, options: CoalesceKeyValueOptions<Pin> = {}) {
  const sent: string[] = []
  const request = async <T>(what: string, pin: Pin | undefined, answer: T): Promise<T> => {
    const at = sent.push(what) - 1
    if (pin != null) sent[at] += ` as ${await pin}`
    await (instead[what]?.() ?? wait(100))
    return answer
  }
  const value = (key: string): string => key.toUpperCase()
  const item = (key: string) => ({ value: value(key), modifiedAt: 1 })
  const calls = coalesceKeyValue<Pin>({
    getItem: (key, pin) => request(`get ${key}`, pin, value(key)),
    getItemWithMeta: (key, pin) => request(`look at ${key}`, pin, item(key)),
    setItem: (key, to, pin) => request(`set ${key}=${to}`, pin, undefined),
    removeItem: (key, pin) => request(`remove ${key}`, pin, undefined),
    multiGet: (keys, pin) => request(`get [${keys.join()}]`, pin, keys.map(value)),
    multiGetWithMeta: (keys, pin) => request(`look at [${keys.join()}]`, pin, keys.map(item)),
    multiSet: (entries, pin) => request(`set [${entries.map(e => e.join('=')).join()}]`, pin, undefined),
    multiRemove: (keys, pin) => request(`remove [${keys.join()}]`, pin, undefined),
  }, options)
  return { calls, sent }
}

/** The answer to each call, or its error. */
const outcomes = async (calls: Promise<unknown>[]): Promise<unknown[]> =>
  (await Promise.allSettled(calls)).map(r => (r.status === 'fulfilled' ? r.value : r.reason) as unknown)

describe('calls of one turn', () => {
  it('go out together, each with its own answer', async () => {
    const cases: Record<string, { made: (p: Calls) => Promise<unknown>[]; sent: string[]; answers?: unknown[] }> = {
      'one call': { made: p => [p.getItem('a')], sent: ['get a'], answers: ['A'] },
      'one key twice': { made: p => [p.getItem('a'), p.getItem('a')], sent: ['get a'], answers: ['A', 'A'] },
      'several keys': {
        made: p => ['a', 'b', 'a'].map(key => p.getItem(key)), sent: ['get [a,b]'], answers: ['A', 'B', 'A'],
      },
      'calls of different kinds': {
        made: p => [p.getItem('a'), p.getItemWithMeta('b'), p.setItem('c', '1'), p.removeItem('d')],
        sent: ['get a', 'look at b', 'set c=1', 'remove d'],
        answers: ['A', { value: 'B', modifiedAt: 1 }, undefined, undefined],
      },
      'several of a kind': {
        made: p => [p.getItemWithMeta('a'), p.getItemWithMeta('b'), p.removeItem('c'), p.removeItem('d')],
        sent: ['look at [a,b]', 'remove [c,d]'],
        answers: [{ value: 'A', modifiedAt: 1 }, { value: 'B', modifiedAt: 1 }, undefined, undefined],
      },
      'a key that is saved twice': {
        made: p => [p.setItem('a', '1'), p.setItem('b', '2'), p.setItem('a', '3')], sent: ['set [a=3,b=2]'],
      },
      'a key that is saved and removed, and the other way round': {
        made: p => [p.setItem('a', '1'), p.removeItem('a'), p.removeItem('b'), p.setItem('b', '2')],
        sent: ['remove a', 'set b=2'],
      },
      // An app may hand over none by mistake, and that must not delete anything.
      'no value': { made: p => [p.setItem('a', undefined as unknown as string)], sent: ['set a=undefined'] },
    }
    await each(cases, async ({ made, sent, answers }) => {
      const p = gathered()
      const all = made(p.calls)
      expect(await outcomes(all)).toEqual(answers ?? all.map(() => undefined))
      expect(p.sent).toEqual(sent)
      expect(jest.getTimerCount()).toBe(0)
    })
  })

  it('go out when it ends, whatever is on its way, unless there is a limit', async () => {
    const { calls, sent } = gathered()
    const all = [calls.getItem('a'), calls.getItem('b')]
    await Promise.resolve()
    expect(sent).toEqual(['get [a,b]'])
    all.push(calls.getItem('b'))
    await Promise.resolve()
    expect(sent).toEqual(['get [a,b]', 'get b'])
    expect(await outcomes(all)).toEqual(['A', 'B', 'B'])
  })
})

describe('a batch that fails', () => {
  it('is taken apart when one key may be to blame, and not when it is about them all', async () => {
    const aboutAll: string[] = [
      ErrorCode.ACCOUNT_RESTRICTED, ErrorCode.ACCOUNT_UNAVAILABLE, ErrorCode.ACCOUNT_UNDETERMINED,
      ErrorCode.AUTH_EXPIRED, ErrorCode.CANCELLED, ErrorCode.NETWORK_UNAVAILABLE, ErrorCode.NOT_SIGNED_IN,
      ErrorCode.QUOTA_EXCEEDED, ErrorCode.RATE_LIMITED, ErrorCode.TIMEOUT, ErrorCode.UNSUPPORTED_PLATFORM,
    ]
    await each(ErrorCode, async (code) => {
      const failure = new CloudSyncError(code, 'no')
      const { calls, sent } = gathered({ 'get [a,b]': fails(failure), 'get b': fails(bad) })
      const answers = await outcomes(['a', 'b'].map(key => calls.getItem(key)))
      const isAboutAll = aboutAll.includes(code)
      expect(answers).toEqual(isAboutAll ? [failure, failure] : ['A', bad])
      expect(sent).toEqual(isAboutAll ? ['get [a,b]'] : ['get [a,b]', 'get a', 'get b'])
    })
    const { calls } = gathered({ 'get [a,b]': fails(new TypeError('odd')) })
    expect(await outcomes(['a', 'b'].map(key => calls.getItem(key)))).toEqual(['A', 'B'])
  })

  it('tells the callers of the keys it names, and not the others', async () => {
    const naming = (key: string) => fails(batchError([{ key, error: bad }]))
    const read = (...keys: string[]) => (p: Calls): Promise<unknown>[] => keys.map(key => p.getItem(key))
    await each({
      'a read': {
        made: read('a', 'b', 'b', 'c'), instead: { 'get [a,b,c]': naming('b') },
        sent: ['get [a,b,c]', 'get [a,c]'], answers: ['A', bad, bad, 'C'],
      },
      'a read that fails for another key the second time': {
        made: read('a', 'b', 'c', 'd'), instead: { 'get [a,b,c,d]': naming('b'), 'get [a,c,d]': naming('c') },
        sent: ['get [a,b,c,d]', 'get [a,c,d]', 'get a', 'get d'], answers: ['A', bad, bad, 'D'],
      },
      'a read that names a key nobody asked for': {
        made: read('a', 'b'), instead: { 'get [a,b]': naming('x') },
        sent: ['get [a,b]', 'get a', 'get b'], answers: ['A', 'B'],
      },
      // It has saved the others.
      'a save': {
        made: (p: Calls) => ['a', 'b', 'c'].map(key => p.setItem(key, '1')),
        instead: { 'set [a=1,b=1,c=1]': naming('b') },
        sent: ['set [a=1,b=1,c=1]'], answers: [undefined, bad, undefined],
      },
    }, async ({ made, instead, sent, answers }) => {
      const p = gathered(instead)
      expect(await outcomes(made(p.calls))).toEqual(answers)
      expect(p.sent).toEqual(sent)
    })
  })

  it('is on its way until the last of its keys has been asked for, a few at a time', async () => {
    const keys = [...'abcdefgh']
    const { calls, sent } = gathered({ 'get [a,b,c,d,e,f,g,h]': fails(bad) }, { atOnce: { reads: 1, writes: 1 } })
    const all = keys.map(key => calls.getItem(key))
    await wait(50)
    all.push(calls.getItem('z'))
    const progress: number[] = []
    for (let i = 0; i < 4; i++) {
      progress.push(sent.length)
      await wait(100)
    }
    expect(progress).toEqual([1, 1 + 6, 1 + 8, 1 + 8 + 1])
    expect(await outcomes(all)).toEqual([...'ABCDEFGHZ'])
  })
})

describe('with as many requests on their way as the service takes', () => {
  it('calls wait for one of them to end, well or not, and go out together', async () => {
    const no = fails(bad)
    const cases: Record<string, Instead> = { 'an answer': {}, 'a failure': { 'get a': no, 'set x=1': no } }
    await each(cases, async (instead) => {
      const { calls, sent } = gathered(instead, { atOnce: { reads: 2, writes: 1 } })
      const all: Promise<unknown>[] = []
      const call = async (...made: Promise<unknown>[]): Promise<void> => {
        all.push(Promise.allSettled(made))
        await wait(10)
      }
      await call(calls.getItem('a'))
      await call(calls.getItem('b'), calls.getItem('c'))
      await call(calls.getItem('d'))
      await call(calls.getItem('e'), calls.getItem('a'))
      // Reads and writes are not in each other's way, and batches only in that of their own keys.
      await call(calls.setItem('x', '1'))
      await call(calls.multiSet([['x', '2']]), calls.multiSet([['y', '1']]), calls.multiRemove(['z']))
      const atOnce = ['get a', 'get [b,c]', 'set x=1', 'set [y=1]', 'remove [z]']
      expect(sent).toEqual(atOnce)
      await Promise.all(all)
      expect(sent).toEqual([...atOnce, 'get [d,e,a]', 'set [x=2]'])
    })
  })

  it('calls wait for other keys for a few seconds at most, and for their own as long as it takes', async () => {
    const slow = { 'set a=1': () => wait(20_000), 'set b=1': () => wait(60_000) }
    const { calls, sent } = gathered(slow, { atOnce: { reads: 1, writes: 1 } })
    const all = [calls.setItem('a', '1')]
    await wait(10)
    all.push(calls.setItem('a', '2'), calls.setItem('b', '1'))
    await wait(4_900)
    expect(sent).toEqual(['set a=1'])
    await wait(200)
    expect(sent).toEqual(['set a=1', 'set b=1'])
    await wait(14_500)
    expect(sent).toHaveLength(2)
    // By now the first one is done and the other is not.
    await wait(5_100)
    expect(sent).toEqual(['set a=1', 'set b=1', 'set a=2'])
    all.push(calls.setItem('c', '1'))
    await wait(5_100)
    expect(sent.at(-1)).toBe('set c=1')
    await wait(60_000)
    await Promise.all(all)
    expect(jest.getTimerCount()).toBe(0)
  })
})

describe('calls of two users', () => {
  const alice = Promise.resolve('alice')
  const bob = Promise.resolve('bob')

  it('never share a request', async () => {
    const { calls, sent } = gathered({}, { signInOf: pin => pin })
    const nobody = Promise.reject(bad)
    const answers = await outcomes([
      calls.setItem('a', '1', alice), calls.setItem('b', '2', bob), calls.setItem('c', '3', Promise.resolve('alice')),
      calls.setItem('a', '4', bob), calls.setItem('d', '5', nobody), calls.setItem('e', '6', nobody),
    ])
    // Those of somebody unknown fail with the error of a request of their own.
    expect(answers).toEqual([undefined, undefined, undefined, undefined, bad, bad])
    expect(sent.splice(0)).toEqual(['set [a=1,c=3] as alice', 'set [b=2,a=4] as bob', 'set d=5', 'set e=6'])

    await outcomes([alice, bob].flatMap(user => [
      calls.getItem('a', user), calls.getItemWithMeta('a', user),
      calls.multiGet(['b'], user), calls.multiGetWithMeta(['b'], user),
    ]))
    const reads = ['get [b]', 'get a', 'look at [b]', 'look at a']
    expect(sent.sort()).toEqual(reads.flatMap(read => [`${read} as alice`, `${read} as bob`]))
  })

  it('that have to wait are those of who was there when they were made', async () => {
    let user = alice
    const { calls, sent } = gathered({}, { atOnce: { reads: 1, writes: 1 }, hold: () => user, signInOf: pin => pin })
    const all = [calls.setItem('a', '1')]
    await wait(10)
    all.push(calls.removeItem('b'), calls.removeItem('c'))
    await wait(10)
    user = bob
    all.push(calls.removeItem('d'), calls.multiRemove(['a']), calls.multiRemove(['e']))
    await Promise.all(all)
    // A call that does not have to wait is for whoever is there, and nobody asks who that is.
    await calls.multiRemove(['b'])
    expect(sent.sort()).toEqual([
      'remove [a] as bob', 'remove [b,c] as alice', 'remove [b]', 'remove [e]', 'remove d as bob', 'set a=1',
    ])
  })
})

describe('calls that each follow something of their own', () => {
  const KEYS = Array.from({ length: 30 }, (_, i) => `k${i}`)
  const values = Object.fromEntries(KEYS.map(key => [key, `of ${key}`]))
  /** A time of its own for each key and value. */
  const later = (text: string): Promise<void> => wait(Number(text.replace(/\D/g, '')))

  it('need few requests to CloudKit in a store that mirrors, or one whose codec takes its time', async () => {
    const codec = {
      encode: (value: string) => later(value).then(() => `<${value}>`),
      decode: (value: string) => value.slice(1, -1),
    }
    await each<CloudStoreOptions>({
      mirror: { providers: ['icloudKV', 'cloudKit'], writeMode: 'mirror' },
      codec: { providers: ['cloudKit'], codec },
    }, async (options) => {
      const cloud = fakeICloud()
      const kv = new Map<string, string>()
      const { kvSetItem, kvGetItem } = native.module
      kvSetItem.mockImplementation((key: string, value: string) => later(key).then(() => void kv.set(key, value)))
      kvGetItem.mockImplementation((key: string) => later(key).then(() => kv.get(key) ?? null))
      const store = createCloudStore(options)
      await Promise.all(KEYS.map(key => store.setItem(key, values[key])))
      expect(cloud.requests).toEqual(['save 1', 'save 29'])
      if (options.codec == null) expect(Object.fromEntries(kv)).toEqual(values)

      kv.clear()
      expect(await Promise.all(KEYS.map(key => store.getItem(key)))).toEqual(Object.values(values))
      expect(cloud.requests.length).toBeLessThanOrEqual(2 + 4)
      store.dispose()
    })
  })

  it('need few requests to CloudKit over REST, and to Google Drive for looking up files', async () => {
    const server = fakeCloudKits({ t: 'alice' })
    const cloudKit = createCloudKitProvider({
      name: 'cloudKit:waiting', containerIdentifier: 'iCloud.test', apiToken: 'api', environment: 'development',
      getAuthToken: () => 't', fetchImpl: server.fetchImpl,
    })
    const drives = fakeDrives({ t: 'alice' })
    drives.state.before = server.state.before = () => wait(50)
    const drive = createGoogleDriveProvider({
      name: 'drive:waiting', getAccessToken: () => 't', getAccountId: () => 'alice', fetchImpl: drives.fetchImpl,
    })
    for (const key of KEYS) drives.seed('alice', key, values[key])
    const all: Promise<unknown>[] = []
    for (const key of KEYS) {
      all.push(cloudKit.setItem(key, values[key]), cloudKit.getItemWithMeta!('nothing'), drive.getItem(key))
      await wait(1)
    }
    const answers = await outcomes(all)
    expect(answers.filter((_, i) => i % 3 === 2)).toEqual(Object.values(values))
    expect(server.valuesOf('alice')).toEqual(values)
    const asked = (path: string): number[] => server.calls.filter(c => c.path === path).map(c => c.names.length)
    expect(asked('records/modify')).toEqual([1, 29])
    expect(asked('records/lookup')).toEqual([1, 1])
    // Six at once, and one for what has gathered when each of them ends.
    expect(drives.calls.filter(({ id }) => id === '').length).toBeLessThanOrEqual(13)
  })
})
