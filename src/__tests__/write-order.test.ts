import { __resetConfig, configureCloudKit, configureGoogleDrive, configureGoogleDriveFiles } from '../config'
import { type CloudSyncError, ErrorCode } from '../errors'
import { bytesToBase64 } from '../internal/base64'
import { assets, cloudKit, createCloudKitProvider } from '../providers/cloudKit'
import { cloudKitBackup } from '../providers/cloudKitBackup'
import { cloudKitEncrypted } from '../providers/cloudKitEncrypted'
import { createGoogleDriveProvider, googleDrive } from '../providers/googleDrive'
import { googleDriveFiles } from '../providers/googleDriveFiles'
import { icloudDocuments } from '../providers/icloudDocuments'
import type { CloudProvider } from '../types'
import { bytesOf, each, fakeCloudKits, fakeDrives, fakeICloud, native, onOwnClock, textOf, wait } from './fakes'

/**
 * Of several writes to one key or file the one that was asked for last stays: with single calls and
 * batches alike, whether the app waits for the ones before or not, and however long each of them
 * takes. What has to wait for that never gets to another user.
 */

onOwnClock()

const { CANCELLED, NETWORK_UNAVAILABLE } = ErrorCode
const failing = (code: string): Error => Object.assign(new Error('no'), { code })

/** What becomes of each call. */
const outcomes = async (calls: Promise<unknown>[]): Promise<string[]> =>
  (await Promise.allSettled(calls)).map(r => (r.status === 'fulfilled' ? 'done' : (r.reason as CloudSyncError).code))

afterEach(() => {
  native.reset()
  __resetConfig()
})

type User = 'alice' | 'bob'
type Delay = () => Promise<void>

interface Cloud {
  provider: CloudProvider
  valuesOf: (user: User) => Record<string, unknown>
  signIn: (user: User) => void
}

const REST = { containerIdentifier: 'iCloud.test', apiToken: 'api', environment: 'development' } as const
const USERS = { alice: 'alice', bob: 'bob' }

const onDevice = (provider: CloudProvider) => (delay: Delay): Cloud => {
  const { state, valuesOf } = fakeICloud()
  state.delay = delay
  return { provider, valuesOf, signIn: to => void (state.account = to) }
}

const CLOUDS: Record<string, (delay: Delay) => Cloud> = {
  'cloudKit natively': onDevice(cloudKit),
  'cloudKitEncrypted': onDevice(cloudKitEncrypted),
  'cloudKit over REST': (delay) => {
    let user = 'alice'
    const { state, valuesOf, fetchImpl } = fakeCloudKits(USERS)
    state.before = delay
    const provider = createCloudKitProvider({
      ...REST, name: 'rest', getAuthToken: () => user, getAccountId: () => user, fetchImpl, timeoutMs: 600_000,
    })
    return { provider, valuesOf, signIn: to => void (user = to) }
  },
  'googleDrive': (delay) => {
    let user = 'alice'
    const { state, valuesOf, fetchImpl } = fakeDrives(USERS)
    state.before = delay
    const provider = createGoogleDriveProvider({
      name: 'drive', getAccessToken: () => user, getAccountId: () => user, fetchImpl, timeoutMs: 600_000,
    })
    return { provider, valuesOf, signIn: to => void (user = to) }
  },
}

/** The same numbers for the same seed, so that a failure can be looked at again. */
const seeded = (seed: number) => (below: number): number => {
  seed = (seed * 48271) % 2147483647
  return seed % below
}

describe('of several writes to one key the last one stays', () => {
  it('whichever calls they are', async () => {
    const both = (value: string): [string, string][] => [['a', value], ['b', value]]
    const cases: Record<string, { made: (p: CloudProvider) => Promise<unknown>[]; left: Record<string, string> }> = {
      'a save after a batch': { made: p => [p.multiSet!(both('1')), p.setItem('a', '2')], left: { a: '2', b: '1' } },
      'a save after a batch that has to wait itself': {
        made: p => [p.setItem('b', '1'), p.multiSet!(both('2')), p.setItem('a', '3')], left: { a: '3', b: '2' },
      },
      'a save after a batch of removals': {
        made: p => [p.multiSet!(both('1')), p.multiRemove!(['a', 'b']), p.setItem('a', '2')], left: { a: '2' },
      },
      'a removal after a batch': { made: p => [p.multiSet!(both('1')), p.removeItem('a')], left: { b: '1' } },
      'one batch after another': {
        made: p => [p.multiSet!(both('1')), p.multiSet!(both('2').reverse()), p.multiSet!([['a', '3']])],
        left: { a: '3', b: '2' },
      },
      'one single call after another, behind a batch': {
        made: p => [p.multiSet!(both('1')), p.setItem('a', '2'), p.removeItem('a'), p.setItem('a', '3')],
        left: { a: '3', b: '1' },
      },
      'a save the moment a batch is done, with one waiting behind that': {
        made: p => [p.multiSet!(both('1')).then(() => p.setItem('a', '3')), p.setItem('a', '2')],
        left: { a: '3', b: '1' },
      },
    }
    await each(CLOUDS, open => each(cases, async ({ made, left }) => {
      const { provider, valuesOf } = open(() => wait(50))
      await Promise.all(made(provider))
      expect(valuesOf('alice')).toEqual(left)
    }))
  })

  it('after a request that takes longer than others wait for', async () => {
    await each(CLOUDS, async (open) => {
      let requests = 0
      const { provider, valuesOf } = open(() => wait((requests += 1) === 1 ? 20_000 : 1))
      const all = [provider.setItem('a', 'slow')]
      await wait(10)
      all.push(provider.setItem('a', 'last'), provider.setItem('b', 'last'))
      await Promise.all(all)
      expect(valuesOf('alice')).toEqual({ a: 'last', b: 'last' })
    })
  })

  it('in any mixture of calls and times', async () => {
    const seeds = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`seed ${i + 1}`, i + 1]))
    await each(CLOUDS, open => each(seeds, async (seed) => {
      const pick = seeded(seed)
      const { provider, valuesOf } = open(() => wait([0, 1, 40, 900, 8_000][pick(5)]))
      const keys = ['a', 'b', 'c', 'd', 'e']
      const want = new Map<string, string>()
      const all: Promise<void>[] = []
      for (let step = 0; step < 40; step++) {
        const some = keys.filter(() => pick(2) === 0)
        const key = keys[pick(keys.length)]
        const what = pick(6)
        const value = `${step}`
        const isRemoval = what === 2 || what === 5
        for (const k of what < 3 ? [key] : some)
          if (isRemoval) want.delete(k)
          else want.set(k, value)
        if (what < 2) all.push(provider.setItem(key, value))
        else if (what === 2) all.push(provider.removeItem(key))
        else if (what < 5) all.push(provider.multiSet!(some.map(k => [k, value])))
        else all.push(provider.multiRemove!(some))
        // Often in the same turn, sometimes much later.
        await wait([0, 0, 1, 30, 6_000][pick(5)])
      }
      const done = Promise.all(all)
      await wait(3_600_000)
      await done
      expect(valuesOf('alice')).toEqual(Object.fromEntries(want))
    }))
  })

  it('and none that waits is written for somebody who has signed in since', async () => {
    await each(CLOUDS, async (open, name) => {
      const { provider, valuesOf, signIn } = open(() => wait(50))
      const alices = [provider.setItem('a', 'of alice')]
      await wait(10)
      alices.push(
        provider.setItem('b', 'of alice'), provider.multiSet!([['a', 'of alice, too'], ['c', 'of alice']]),
        provider.setItem('c', 'of alice, too')
      )
      await wait(10)
      signIn('bob')
      const bobs = provider.setItem('b', 'of bob')
      const result = await outcomes([...alices, bobs])
      expect(valuesOf('bob')).toEqual({ b: 'of bob' })
      // The first one is on its way already. With Drive that is only the question which file it is.
      const isWritten = name !== 'googleDrive'
      expect(result).toEqual([isWritten ? 'done' : CANCELLED, CANCELLED, CANCELLED, CANCELLED, 'done'])
      expect(valuesOf('alice')).toEqual(isWritten ? { a: 'of alice' } : {})
    })
  })

  it('and none that waits is written when nobody can say whose it is', async () => {
    const { state, requests } = fakeICloud()
    state.account = null
    native.module.ckGetUserId.mockRejectedValue(failing(NETWORK_UNAVAILABLE))
    const first = cloudKit.setItem('a', '1')
    await wait(1)
    expect(await outcomes([first, cloudKit.setItem('b', '1')])).toEqual(['done', NETWORK_UNAVAILABLE])
    expect(requests).toEqual(['save 1'])
  })
})

describe('a Drive batch behind a write to one of its names', () => {
  /** A Drive that does not say which file it has made, so that only a listing can tell. */
  function silentDrive() {
    const drives = fakeDrives(USERS)
    const state = { listingFails: false }
    drives.state.answer = (call, through, url) => {
      if (state.listingFails && url.searchParams.has('q')) return drives.reply('', 500)
      const response = through()
      return call.startsWith('POST') ? drives.reply('no JSON') : response
    }
    const provider = createGoogleDriveProvider({
      name: 'drive', getAccessToken: () => 'alice', fetchImpl: drives.fetchImpl,
    })
    return { drives, state, provider }
  }

  it('finds the file which that write has made', async () => {
    const { drives, provider } = silentDrive()
    await Promise.all([provider.setItem('a', '1'), provider.multiSet!([['a', '2'], ['b', '2'], ['c', '2']])])
    expect(drives.filesOf('alice')).toEqual(['a=2', 'b=2', 'c=2'])
    const other = silentDrive()
    other.drives.seed('alice', 'b', 'old')
    await Promise.all([other.provider.setItem('a', '1'), other.provider.multiRemove!(['a', 'b', 'c'])])
    expect(other.drives.filesOf('alice')).toEqual([])
  })

  it('leaves the order as it is when it fails before its turn', async () => {
    await each({
      saves: (p: CloudProvider) => p.multiSet!([['a', '2'], ['b', '2'], ['c', '2']]),
      removals: (p: CloudProvider) => p.multiRemove!(['a', 'b', 'c']),
    }, async (batch) => {
      const { drives, state, provider } = silentDrive()
      drives.seed('alice', 'a', 'old')
      expect(await provider.getItem('a')).toBe('old')
      state.listingFails = true
      let patches = 0
      drives.state.before = async (call) => {
        if (call.startsWith('PATCH') && (patches += 1) === 1) await wait(20_000)
      }
      const first = provider.setItem('a', 'first')
      expect(await outcomes([batch(provider)])).not.toEqual(['done'])
      const last = provider.setItem('a', 'last')
      await wait(100)
      // The first one is still on its way.
      expect(patches).toBe(1)
      await Promise.all([first, last])
      expect(drives.valuesOf('alice')).toEqual({ a: 'last' })

      // The names that nothing was written to are free again.
      state.listingFails = false
      await provider.setItem('b', 'later')
      expect(drives.valuesOf('alice')).toEqual({ a: 'last', b: 'later' })
    })
  })
})

/** A small file is there before a large one, and a removal is done before either. */
const LARGE = '/tmp/large'
const SMALL = '/tmp/small'
const timeFor = (uri: string): number => (uri === LARGE ? 40 : 5)

interface Files {
  save: (uri: string) => Promise<unknown>
  remove: () => Promise<unknown>
  stored: (user?: User) => Record<string, unknown>
  signIn: (user: User) => void
}

/** What the native module does with files. They are stored by account and place. */
function deviceFiles() {
  const { state } = fakeICloud()
  const stored = new Map<string, string>()
  const sent: string[] = []
  const running = new Map<string, () => void>()
  const put = (path: string, uri: string) => new Promise<void>((resolve, reject) => {
    const place = `${state.account}:${path}`
    sent.push(path)
    const timer = setTimeout(() => {
      running.delete(path)
      stored.set(place, uri)
      resolve()
    }, timeFor(uri))
    running.set(path, () => {
      clearTimeout(timer)
      running.delete(path)
      reject(failing(CANCELLED))
    })
  })
  const remove = async (path: string): Promise<boolean> => {
    const place = `${state.account}:${path}`
    sent.push(`no ${path}`)
    await wait(1)
    return [...stored.keys()].filter(key => key.startsWith(place)).map(key => stored.delete(key)).length > 0
  }
  const on = native.module
  on.ckSaveAsset.mockImplementation((_: string, record: string, field: string, uri: string, zone: string | null) =>
    put(`${zone ?? ''}/${record}/${field}`, uri))
  on.ckDeleteRecord.mockImplementation((record: string, zone: string | null) => remove(`${zone ?? ''}/${record}/`))
  on.ckCancelAsset.mockImplementation((record: string, field: string) => {
    const cancel = running.get(`/${record}/${field}`)
    cancel?.()
    return Promise.resolve(cancel != null)
  })
  on.docSave.mockImplementation((uri: string, name: string) => put(name, uri).then(() => `icloud/${name}`))
  on.docRemove.mockImplementation(remove)
  return {
    sent,
    stored: (user: User = 'alice') => Object.fromEntries(
      [...stored].filter(([place]) => place.startsWith(user)).map(([place, uri]) => [place.replace(`${user}:`, ''), uri])
    ),
    signIn: (user: User) => void (state.account = user),
  }
}

/** Files are read by the app where the bytes go over REST. Each has its own name in it. */
function readFiles(): void {
  configureGoogleDriveFiles({
    statSize: uri => wait(timeFor(uri)).then(() => uri.length),
    readChunk: uri => Promise.resolve(bytesToBase64(bytesOf(uri))),
    writeChunk: () => Promise.resolve(), appendChunk: () => Promise.resolve(),
  })
}

const FILES: Record<string, () => Files> = {
  'assets natively': () => ({
    ...deviceFiles(),
    save: fileUri => assets.save({ recordName: 'r', fieldName: 'f', fileUri }),
    remove: () => assets.remove({ recordName: 'r' }),
  }),
  'documents': () => ({
    ...deviceFiles(),
    save: fileUri => icloudDocuments.save({ name: 'd', fileUri }),
    remove: () => icloudDocuments.remove('d'),
  }),
  'assets over REST': () => {
    native.setPlatform('android')
    readFiles()
    let user: User = 'alice'
    const server = fakeCloudKits(USERS)
    configureCloudKit({
      ...REST,
      getAuthToken: () => user,
      getAccountId: () => user,
      fetchImpl: (async (url: string, init: RequestInit) => {
        if (!url.includes('/assets/upload')) return await server.fetchImpl(url, init)
        const body = JSON.stringify({ tokens: [{ url: 'https://upload.example/asset' }] })
        return { ok: true, status: 200, headers: new Headers(), text: () => Promise.resolve(body) }
      }) as unknown as typeof fetch,
      // The host takes the bytes, and what it answers goes on the record.
      xhrImpl: () => {
        const request = {
          status: 200, responseText: '', upload: {}, onload: undefined as undefined | (() => void),
          open: () => {}, setRequestHeader: () => {},
          send: (bytes: Uint8Array) => {
            request.responseText = JSON.stringify({ singleFile: textOf(bytes) })
            setTimeout(() => request.onload?.(), timeFor(textOf(bytes)))
          },
        }
        return request as unknown as XMLHttpRequest
      },
    })
    return {
      save: fileUri => assets.save({ recordName: 'r', fieldName: 'value', fileUri }),
      remove: () => assets.remove({ recordName: 'r' }),
      stored: (of = 'alice') => server.valuesOf(of),
      signIn: to => void (user = to),
    }
  },
  'files in Google Drive': () => {
    readFiles()
    let user: User = 'alice'
    const drives = fakeDrives(USERS)
    configureGoogleDrive({ getAccessToken: () => user, fetchImpl: drives.fetchImpl })
    return {
      save: fileUri => googleDriveFiles.save({ name: 'f', fileUri }),
      remove: () => googleDrive.removeItem('f'),
      stored: (of = 'alice') => drives.valuesOf(of),
      signIn: to => void (user = to),
    }
  },
}

describe('of several writes of one file the last one stays', () => {
  it('whatever they are', async () => {
    const cases: Record<string, { made: (f: Files) => Promise<unknown>[]; left: string[] }> = {
      'a small file after a large one': { made: f => [f.save(LARGE), f.save(SMALL)], left: [SMALL] },
      'a removal after a save': { made: f => [f.save(LARGE), f.remove()], left: [] },
      'a save after a removal': { made: f => [f.save(LARGE), f.remove(), f.save(SMALL)], left: [SMALL] },
    }
    await each(FILES, open => each(cases, async ({ made, left }) => {
      const files = open()
      await Promise.all(made(files))
      expect(Object.values(files.stored())).toEqual(left)
    }))
  })

  it('and none is saved for somebody who signs in meanwhile', async () => {
    await each(FILES, async (open, name) => {
      const files = open()
      const saved = outcomes([files.save(LARGE), files.save(SMALL)])
      await wait(2)
      files.signIn('bob')
      const isOnDevice = ['assets natively', 'documents'].includes(name)
      expect(await saved).toEqual([isOnDevice ? 'done' : CANCELLED, CANCELLED])
      expect(files.stored('bob')).toEqual({})
    })
  })

  const save = (fileUri: string, fieldName = 'f', recordName = 'r', zoneName?: string): Promise<void> =>
    assets.save({ recordName, fieldName, fileUri, zoneName })

  it('and none has to wait for that of another file, or suffers when that before it fails', async () => {
    const { sent, stored } = deviceFiles()
    native.module.ckSaveAsset.mockRejectedValueOnce(failing(NETWORK_UNAVAILABLE))
    const all = [
      save(LARGE), save(SMALL), save(SMALL, 'g'), save(SMALL, 'f', 's'), save(SMALL, 'f', 'r', 'Z'),
      icloudDocuments.save({ name: 'd', fileUri: LARGE }), icloudDocuments.save({ name: 'e', fileUri: SMALL }),
    ]
    // At once. Only the second one waits, for the first one to fail.
    expect(sent).toEqual(['/r/g', '/s/f', 'Z/r/f', 'd', 'e'])
    expect(await outcomes(all)).toEqual([NETWORK_UNAVAILABLE, ...Array<string>(6).fill('done')])
    expect(stored()).toEqual({ '/r/f': SMALL, '/r/g': SMALL, '/s/f': SMALL, 'Z/r/f': SMALL, 'd': LARGE, 'e': SMALL })
  })

  it('and none is saved after it was cancelled, or after the backup it is has been removed', async () => {
    const { sent, stored } = deviceFiles()
    const of = { recordName: 'r', fieldName: 'f' }
    const others = [['g'], ['f', 's']].flatMap(to => [save(SMALL, ...to), save(LARGE, ...to)])
    const saves = outcomes([save(LARGE), save(SMALL), save(LARGE)])
    expect(await assets.cancel(of)).toBe(true)
    expect(await saves).toEqual([CANCELLED, CANCELLED, CANCELLED])
    expect(await outcomes(others)).toEqual(['done', 'done', 'done', 'done'])
    expect(sent.sort()).toEqual(['/r/f', '/r/g', '/r/g', '/s/f', '/s/f'])
    expect(await assets.cancel(of)).toBe(false)

    const backups = outcomes([cloudKitBackup.save(LARGE), cloudKitBackup.save(SMALL)])
    await cloudKitBackup.remove()
    expect(await backups).toEqual([CANCELLED, CANCELLED])
    expect(stored()).toEqual({ '/r/g': LARGE, '/s/f': LARGE })
  })

  it('and over REST only one that still waits can be cancelled, so that a removal waits for the other', async () => {
    const files = FILES['assets over REST']()
    const of = { recordName: 'r', fieldName: 'value' }
    const saves = outcomes([files.save(SMALL), files.save(LARGE), files.save(SMALL)])
    // Long enough for the first one, so that the second one is on its way.
    await wait(30)
    expect(await assets.cancel(of)).toBe(true)
    await wait(1)
    expect(await assets.cancel(of)).toBe(false)
    expect(await saves).toEqual(['done', 'done', CANCELLED])
    expect(files.stored()).toEqual({ r: LARGE })
    const backup = outcomes([cloudKitBackup.save(SMALL, of), cloudKitBackup.remove(of)])
    expect(await backup).toEqual(['done', 'done'])
    expect(files.stored()).toEqual({})
  })
})
