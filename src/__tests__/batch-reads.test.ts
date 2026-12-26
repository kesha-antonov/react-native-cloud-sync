import { batchError, CloudSyncError, ErrorCode } from '../errors'
import { createCloudKitProvider } from '../providers/cloudKit'
import { createGoogleDriveProvider } from '../providers/googleDrive'
import { createMemoryProvider, type MemoryProvider } from '../providers/memory'
import type { CloudProvider, CloudStoreOptions, ResolveFn } from '../types'
import { codeOf, device, offline } from './device'
import { each, fakeCloudKits, fakeDrives, onOwnClock } from './fakes'

/**
 * A batched read is as good as reading the keys one at a time: one bad key
 * neither hides the others nor sends them to an older copy, and the caller
 * hears which key it was.
 */

onOwnClock()

const { INVALID_KEY, NETWORK_UNAVAILABLE, PAYLOAD_TOO_LARGE, UNKNOWN } = ErrorCode

/** By the number at the end. */
const newest: ResolveFn = copies =>
  [...copies].sort((x, y) => Number(y.value.split('@')[1]) - Number(x.value.split('@')[1]))[0].value
const both = (run: (options: Partial<CloudStoreOptions>) => Promise<void>): Promise<void> =>
  each({ 'no resolver': {}, 'a resolver': { resolve: newest, repairOnRead: false } }, run)

/** The keys a read fails for, with their codes, or the one code when it has failed as a whole. */
const failed = (read: Promise<unknown>): Promise<unknown> => read.then(
  () => 'nothing',
  (e: CloudSyncError) => (e.failures == null
    ? e.code
    : Object.fromEntries(e.failures.map(f => [f.key, f.error.code])))
)

/** Values that start with `!` cannot be decoded. */
const codec = {
  encode: (v: string) => v,
  decode: (v: string) => {
    if (v.startsWith('!')) throw new Error(`cannot decrypt ${v}`)
    return v
  },
}

/** Makes the provider's batch reads fail for some keys, which it names. Gives the keys of each call. */
function failFor(p: MemoryProvider, isBad: (key: string, call: number) => boolean): string[][] {
  const asked: string[][] = []
  const wrap = <T>(read: (keys: string[]) => Promise<T[]>) => async (keys: string[]): Promise<T[]> => {
    asked.push(keys)
    const bad = keys.filter(key => isBad(key, asked.length))
    if (bad.length === 0) return await read(keys)
    throw batchError(bad.map(key => ({
      key, error: new CloudSyncError(PAYLOAD_TOO_LARGE, `${key} is too large`, { provider: p.name }),
    })))
  }
  p.multiGet = wrap(p.multiGet!.bind(p))
  p.multiGetWithMeta = wrap(p.multiGetWithMeta!.bind(p))
  return asked
}

describe('a batched read', () => {
  it('names every key that cannot be decoded, and no other', () => both(async (options) => {
    const { providers: [a], store, errors } = device(['a'], { ...options, codec })
    a.seed({ a: '1@1', b: '!b', c: '3@1', d: '!d' })
    const bad = { b: UNKNOWN, d: UNKNOWN }
    expect(await failed(store.multiGet(['a', 'b', 'c', 'd', 'gone']))).toEqual(bad)
    expect(await failed(store.getAllItems())).toEqual(bad)
    await expect(store.multiGet(['d']))
      .rejects.toMatchObject({ failures: [{ error: { message: 'cannot decrypt !d', provider: 'a' } }] })
    // The caller knows, so that onError has nothing to tell.
    expect(errors).toEqual([])
    expect(await store.multiGet(['a', 'c', 'gone'])).toEqual([['a', '1@1'], ['c', '3@1'], ['gone', null]])
  }))

  it('takes the other keys from the provider that failed for one', () => both(async (options) => {
    const { providers: [a, b], store, errors } = device(['a', 'b'], options)
    a.seed({ x: 'new@2', y: 'new@2', z: 'new@2' })
    b.seed({ x: 'old@1', y: 'old@1' })
    const asked = failFor(a, key => key === 'x')
    expect(await store.multiGet(['x', 'y', 'z'])).toEqual([['x', 'old@1'], ['y', 'new@2'], ['z', 'new@2']])
    expect(asked).toEqual([['x', 'y', 'z'], ['y', 'z']])
    expect(errors).toMatchObject([{ code: PAYLOAD_TOO_LARGE, provider: 'a' }])

    // Without a batch call there is nothing to ask again.
    a.setFault('getItem', { code: UNKNOWN, only: key => key === 'x' })
    delete a.multiGet
    delete a.multiGetWithMeta
    expect(await store.multiGet(['x', 'y'])).toEqual([['x', 'old@1'], ['y', 'new@2']])
    b.seed({ y: 'old@1' })
    expect(await failed(store.multiGet(['x', 'y']))).toEqual({ x: UNKNOWN })
  }))

  it('gives a provider up that fails for another key each time', () => both(async (options) => {
    const keys = ['r', 's', 't', 'u', 'v', 'w']
    const { providers: [a, b], store } = device(['a', 'b'], options)
    a.seed(Object.fromEntries(keys.map(k => [k, 'new@2'])))
    b.seed(Object.fromEntries(keys.map(k => [k, 'old@1'])))
    const asked = failFor(a, (key, call) => key === keys[call - 1])
    expect(await store.multiGet(keys)).toEqual(keys.map(k => [k, 'old@1']))
    expect(asked).toHaveLength(3)

    // Not before, though no other provider could make up for the key: the caller hears of all there are.
    const { providers: [c], store: other } = device(['c'], { ...options, codec })
    c.seed({ x: '1@1', y: '!y', z: '3@1' })
    const askedAlone = failFor(c, key => key === 'x')
    expect(await failed(other.multiGet(['x', 'y', 'z']))).toEqual({ x: PAYLOAD_TOO_LARGE, y: UNKNOWN })
    expect(askedAlone).toHaveLength(2)
  }))

  it('fails as a whole when nobody answered, or else for the keys that somebody else may have', () =>
    both(async (options) => {
      const { providers: [a, b], store } = device(['a', 'b'], options)
      a.seed({ x: '1@1' })
      b.setFault('getItem', offline)
      expect(await failed(store.multiGet(['x', 'y']))).toEqual({ y: NETWORK_UNAVAILABLE })
      a.setFault('getItem', offline)
      expect(await failed(store.multiGet(['x', 'y']))).toBe(NETWORK_UNAVAILABLE)

      // The one provider is not even asked for a key that is too long for it.
      const { providers: [kv], store: short } = device(['icloudKV'], { ...options, validateKeys: false })
      kv.setFault('getItem', offline)
      expect(await failed(short.multiGet(['x', 'k'.repeat(70)]))).toBe(NETWORK_UNAVAILABLE)
    }))
})

it('a copy that cannot be read is reported where another provider has a good one', async () => {
  for (const options of [{}, { resolve: (c => c[0].value) as ResolveFn, repairOnRead: false }]) {
    const { providers: [a, b], store, errors } = device(['a', 'b'], { ...options, codec })
    a.seed({ k: '!broken' })
    b.seed({ k: 'good' })
    expect(await store.getItem('k')).toBe('good')
    expect(await store.multiGet(['k', 'gone'])).toEqual([['k', 'good'], ['gone', null]])
    const report = { provider: 'a', message: 'cannot decrypt !broken' }
    expect(errors).toMatchObject([report, report])

    // Being offline is not worth a report for every read.
    a.setFault('getItem', offline)
    expect(await store.getItem('k')).toBe('good')
    expect(await store.multiGet(['k'])).toEqual([['k', 'good']])
    expect(errors).toHaveLength(2)
  }
})

it('a resolver that throws, or gives neither a string nor null, fails the key it was asked about', async () => {
  const answers: Record<string, [() => unknown, string]> = {
    bad: [() => {
      throw new TypeError('no idea')
    }, 'no idea'],
    none: [() => undefined, 'resolve must give a string or null, but gave undefined'],
    object: [() => ({ n: 1 }), 'resolve must give a string or null, but gave object'],
  }
  const picky = (([{ value }]) => (value in answers ? answers[value][0]() : value)) as ResolveFn
  const { providers: [a], store } = device(['a'], { resolve: picky })
  a.seed({ ...Object.fromEntries(Object.keys(answers).map((key): [string, string] => [key, key])), y: 'fine' })
  for (const [key, [, message]] of Object.entries(answers)) {
    const error = await store.getItem(key).then(() => null, (e: unknown) => e)
    expect(error).toBeInstanceOf(CloudSyncError)
    expect(error).toMatchObject({ code: UNKNOWN, message: expect.stringContaining(message) as string })
    expect(await failed(store.multiGet([key, 'y']))).toEqual({ [key]: UNKNOWN })
  }

  // Null is an answer: there is no such key. That is no reason to remove it.
  const { providers: [b], store: other } = device(['b'], { resolve: () => null })
  b.seed({ k: '1' })
  expect([await other.getItem('k'), await other.multiGet(['k'])]).toEqual([null, [['k', null]]])
  expect(b.dump()).toEqual({ k: '1' })
})

it('the providers themselves refuse a value that is not a string', async () => {
  const drives = fakeDrives({ a: 'alice' })
  const kits = fakeCloudKits({ a: 'alice' })
  const memory = createMemoryProvider()
  const missing = undefined as unknown as string
  await each<[CloudProvider, () => unknown]>({
    'Google Drive': [
      createGoogleDriveProvider({ getAccessToken: () => 'a', fetchImpl: drives.fetchImpl }),
      () => drives.valuesOf('alice'),
    ],
    'CloudKit over REST': [
      createCloudKitProvider({
        containerIdentifier: 'iCloud.test', apiToken: 'x', environment: 'development',
        getAuthToken: () => 'a', fetchImpl: kits.fetchImpl,
      }),
      () => kits.valuesOf('alice'),
    ],
    'the memory provider': [memory, () => memory.dump()],
  }, async ([provider, stored]) => {
    await provider.setItem('k', 'precious')
    expect(await codeOf(provider.setItem('k', missing))).toBe(INVALID_KEY)
    expect(await codeOf(provider.multiSet!([['l', 'v'], ['k', missing]]))).toBe(INVALID_KEY)
    expect(stored()).toEqual({ k: 'precious' })
  })
})
