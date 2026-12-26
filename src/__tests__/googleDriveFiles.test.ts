import { __resetConfig, configureGoogleDrive, configureGoogleDriveFiles } from '../config'
import { type CloudSyncError, ErrorCode, timedOut } from '../errors'
import {
  type DriveChunkSource, GoogleDriveClient, type GoogleDriveConfig, type GoogleDriveSessionStore,
  type GoogleDriveUploadSession,
} from '../internal/googleDriveRest'
import {
  type FilePiece, type GoogleDriveFileAdapter, lengthOf, type LocalFileAdapter,
} from '../internal/localFiles'
import type { AbortLike } from '../internal/timeout'
import { googleDriveFiles } from '../providers/googleDriveFiles'
import { bytesOf, each, failureOf, fakeDrives, onOwnClock, textOf, wait } from './fakes'

/** Files in Google Drive. They travel in chunks, of four bytes here. */

onOwnClock()

type Client = GoogleDriveClient
type Drives = ReturnType<typeof fakeDrives>
type Progress = (bytesTransferred: number, bytesTotal: number) => void

const NAME = 'db'
const FILE = '0123456'
const SESSIONS = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id='

/** `at`: where its bytes stand in the memory. */
const sourceOf = (text: string, at = 0): DriveChunkSource => ({
  size: text.length,
  read: (start, length) => Promise.resolve(bytesOf('-'.repeat(at) + text).subarray(at + start, at + start + length)),
})

/** What a download writes, or null when there is nothing to download. */
async function downloaded(client: Client, onProgress?: Progress, signal?: AbortLike): Promise<string | null> {
  let text = ''
  const write = (piece: FilePiece, isFirst: boolean): Promise<void> => {
    text = (isFirst ? '' : text) + textOf(piece as Uint8Array)
    return Promise.resolve()
  }
  return await client.downloadFile(NAME, { write }, onProgress, signal) ? text : null
}

const broken = (): Promise<never> => Promise.reject(new SyntaxError('Unexpected token in JSON'))

/** `faults` are what does not work in the app's storage. */
function setup(faults: Partial<GoogleDriveSessionStore> = {}, config: Partial<GoogleDriveConfig> = {}) {
  const drives = fakeDrives({ a1: 'alice', a2: 'alice', b1: 'bob' })
  const app = { token: 'a1' }
  /** The uploads under way that the app remembers over a restart. */
  const kept = new Map<string, GoogleDriveUploadSession>()
  const sessionStore: GoogleDriveSessionStore = {
    get: name => Promise.resolve(kept.get(name) ?? null),
    set: (name, session) => Promise.resolve(void kept.set(name, session)),
    remove: name => Promise.resolve(void kept.delete(name)),
    ...faults,
  }
  const launch = (chunkBytes = 4): Client => new GoogleDriveClient({
    getAccessToken: () => app.token, fetchImpl: drives.fetchImpl, chunkBytes, sessionStore, ...config,
  })
  const upload = (text = FILE, onProgress?: Progress, signal?: AbortLike): Promise<void> =>
    launch().uploadFile(NAME, sourceOf(text), onProgress, signal)
  /** The ranges sent since the last time. A `*` is the question how much has arrived. */
  const ranges = (): string[] =>
    drives.sent().flatMap(line => /content-range: bytes (.+)\/\d+/.exec(line)?.[1] ?? [])
  return { drives, app, kept, launch, upload, ranges }
}

afterEach(() => {
  __resetConfig()
  jest.restoreAllMocks()
})

describe('googleDriveFiles', () => {
  type Files = Record<string, string>

  /** A file system of the app, as a library gives it out: in bytes, or in pieces of base64. */
  const ADAPTERS: Record<string, (files: Files) => LocalFileAdapter> = {
    'in bytes': files => ({
      statSize: uri => Promise.resolve(files[uri].length),
      readBytes: (uri, position, length) => Promise.resolve(bytesOf(files[uri].slice(position, position + length))),
      writeBytes: (uri, bytes) => Promise.resolve(void (files[uri] = textOf(bytes))),
      appendBytes: (uri, bytes) => Promise.resolve(void (files[uri] += textOf(bytes))),
    }),
    'in base64': files => ({
      statSize: uri => Promise.resolve(files[uri].length),
      readChunk: (uri, position, length) => Promise.resolve(btoa(files[uri].slice(position, position + length))),
      writeChunk: (uri, base64) => Promise.resolve(void (files[uri] = atob(base64))),
      appendChunk: (uri, base64) => Promise.resolve(void (files[uri] += atob(base64))),
    }),
  }

  function mount(adapter: LocalFileAdapter) {
    const drives = fakeDrives({ a1: 'alice' })
    configureGoogleDrive({ getAccessToken: () => 'a1', fetchImpl: drives.fetchImpl, chunkBytes: 4 })
    configureGoogleDriveFiles(adapter)
    return drives
  }

  it('saves and fetches chunk by chunk, with the requests that Drive documents', async () => {
    await each(ADAPTERS, async (adapterFor) => {
      const files: Files = { local: FILE }
      const drives = mount(adapterFor(files))
      const onProgress = jest.fn()
      await googleDriveFiles.save({ name: NAME, fileUri: 'local', onProgress })
      files.local = '6543210'
      await googleDriveFiles.save({ name: NAME, fileUri: 'local' })
      expect(await googleDriveFiles.fetch({ name: NAME, destinationUri: 'copy', onProgress })).toBe('copy')
      expect(await googleDriveFiles.fetch({ name: 'none', destinationUri: 'other' })).toBeNull()

      expect(files).toEqual({ local: '6543210', copy: '6543210' })
      const half = { bytesTransferred: 4, bytesTotal: 7, fraction: 4 / 7 }
      const all = { bytesTransferred: 7, bytesTotal: 7, fraction: 1 }
      expect(onProgress.mock.calls).toEqual([[half], [all], [half], [all]])
      const start = 'uploadType=resumable&fields=id,name,modifiedTime,version,size'
      const json = 'content-type: application/json; charset=UTF-8'
      const session = 'PUT upload/drive/v3/files?uploadType=resumable&upload_id='
      // Without a type for it React Native on Android sends no body at all.
      const bytes = 'content-type: application/octet-stream'
      expect(drives.sent()).toEqual([
        expect.stringContaining('(name=\'db\')'),
        `POST upload/drive/v3/files?${start} | ${json} | {"name":"db","parents":["appDataFolder"]}`,
        `${session}1 | content-range: bytes 0-3/7 | ${bytes} | 0123`,
        `${session}1 | content-range: bytes 4-6/7 | ${bytes} | 456`,
        `PATCH upload/drive/v3/files/alice-1?${start} | ${json} | {}`,
        `${session}2 | content-range: bytes 0-3/7 | ${bytes} | 6543`,
        `${session}2 | content-range: bytes 4-6/7 | ${bytes} | 210`,
        'GET drive/v3/files/alice-1?fields=size,md5Checksum',
        'GET drive/v3/files/alice-1?alt=media | range: bytes=0-3',
        'GET drive/v3/files/alice-1?alt=media | range: bytes=4-6',
        // Still the version it was at the start.
        'GET drive/v3/files/alice-1?fields=size,md5Checksum',
        expect.stringContaining('(name=\'none\')'),
      ].map((line: unknown) => typeof line === 'string'
        ? line.replace('alice-1', drives.fileOf('alice', NAME).id)
        : line))
    })
  })

  it('reads on where a library gives it less than it asked for', async () => {
    await each(ADAPTERS, async (adapterFor) => {
      const files: Files = { local: FILE }
      const whole = adapterFor(files)
      const drives = mount('readBytes' in whole
        ? { ...whole, readBytes: (uri, position, length) => whole.readBytes(uri, position, Math.min(length, 3)) }
        : { ...whole, readChunk: (uri, position, length) => whole.readChunk(uri, position, Math.min(length, 3)) })
      await googleDriveFiles.save({ name: NAME, fileUri: 'local' })
      expect(drives.filesOf('alice')).toEqual([`db=${FILE}`])
    })
  })

  it('leaves what is on Drive as it was when the local file is not there, or is not as it was said to be', async () => {
    const lost = (): Promise<never> => Promise.reject(new Error('no such file'))
    await each<Partial<GoogleDriveFileAdapter>>({
      'no size': { statSize: lost },
      // What a library answers that does not check it.
      'none that is a number': { statSize: () => Promise.resolve(undefined as unknown as number) },
      'none that makes sense': { statSize: () => Promise.resolve(-1) },
      'nothing where there should be nothing': { statSize: () => Promise.resolve(0), readChunk: lost },
      'an early end': { readChunk: (_, position) => Promise.resolve(btoa(position === 0 ? '012' : '')) },
      'more than was asked for': { readChunk: () => Promise.resolve(btoa(FILE)) },
    }, async (faults) => {
      const drives = mount({ ...ADAPTERS['in base64']({ local: FILE }), ...faults })
      drives.seed('alice', NAME, 'before')
      const { code, provider } = await failureOf(googleDriveFiles.save({ name: NAME, fileUri: 'local' }))
      expect([code, provider]).toEqual([ErrorCode.UNKNOWN, 'googleDrive'])
      expect(drives.filesOf('alice')).toEqual(['db=before'])
    })
  })

  it('gets the content out of a response of React Native, whose array buffer it may not have', async () => {
    const close = jest.fn()
    const reactNative = globalThis as { FileReader?: unknown; self?: unknown }
    /** As it is up to 0.71. */
    class Reader {
      result: string | null = null
      onload?: () => void
      readAsDataURL(blob: Blob): void {
        void blob.arrayBuffer().then((buffer) => {
          this.result = `data:application/octet-stream;base64,${btoa(textOf(new Uint8Array(buffer)))}`
          this.onload?.()
        })
      }

      readAsArrayBuffer(): void {
        throw new Error('FileReader.readAsArrayBuffer is not implemented')
      }
    }
    const { FileReader: before, self } = reactNative
    Object.assign(reactNative, { FileReader: Reader, self: globalThis })
    try {
      let Answer!: typeof Response
      jest.isolateModules(() => {
        ({ Response: Answer } = jest.requireActual<{ Response: typeof Response }>('whatwg-fetch'))
      })
      await each(ADAPTERS, async (adapterFor) => {
        const files: Files = {}
        const { fetchImpl, seed } = mount(adapterFor(files))
        for (const [name, value] of [[NAME, FILE], ['none', '']]) seed('alice', name, value)
        configureGoogleDrive({
          getAccessToken: () => 'a1',
          chunkBytes: 4,
          fetchImpl: async (url, init) => {
            const answer = await fetchImpl(url, init)
            if (!(url as string).includes('alt=media')) return answer
            const blob = Object.assign(new Blob([await answer.arrayBuffer()]), { close })
            return new Answer(blob, { status: answer.status, headers: answer.headers })
          },
        })
        for (const name of [NAME, 'none']) await googleDriveFiles.fetch({ name, destinationUri: name })
        expect(files).toEqual({ db: FILE, none: '' })
        // What is on the native side is let go of at once.
        expect(close).toHaveBeenCalledTimes(2)
      })
    }
    finally {
      Object.assign(reactNative, { FileReader: before, self })
    }
  })

  it('saves and fetches an empty file as well', async () => {
    const files: Files = { local: '' }
    const drives = mount(ADAPTERS['in bytes'](files))
    const onProgress = jest.fn()
    await googleDriveFiles.save({ name: NAME, fileUri: 'local', onProgress })
    expect(drives.sent().at(-1)).toMatch(/^PUT .+ \| content-range: bytes \*\/0 \| content-type: \S+$/)
    for (const size of ['0', undefined]) {
      Object.assign(drives.fileOf('alice', NAME), { size })
      expect(await googleDriveFiles.fetch({ name: NAME, destinationUri: 'copy', onProgress })).toBe('copy')
    }
    expect(files).toEqual({ local: '', copy: '' })
    const nothing = [{ bytesTransferred: 0, bytesTotal: 0, fraction: 0 }]
    expect(onProgress.mock.calls).toEqual([nothing, nothing, nothing])
  })

  it('says what to call where the app has given it no file system', async () => {
    configureGoogleDrive({ getAccessToken: () => 'a1' })
    const { save, fetch } = googleDriveFiles
    const calls = [save({ name: NAME, fileUri: 'local' }), fetch({ name: NAME, destinationUri: 'copy' })]
    for (const { code, message } of await Promise.all(calls.map(call => failureOf(call))))
      expect([code, message])
        .toEqual([ErrorCode.CONTAINER_MISCONFIGURED, expect.stringContaining('configureGoogleDriveFiles')])
  })
})

it('a file that another device deleted or replaced is looked up again, whatever is done with it', async () => {
  const uses: Record<string, { use: (client: Client) => Promise<unknown>; leaves?: string[] }> = {
    getItem: { use: c => c.getItem(NAME) },
    downloadFile: { use: c => downloaded(c) },
    setItem: { use: c => c.setItem(NAME, 'mine'), leaves: ['db=mine'] },
    uploadFile: { use: c => c.uploadFile(NAME, sourceOf('mine')), leaves: ['db=mine'] },
    removeItem: { use: c => c.removeItem(NAME), leaves: [] },
  }
  for (const theirs of [null, 'theirs'])
    await each(uses, async ({ use, leaves }) => {
      const { drives, launch } = setup()
      const client = launch()
      const { id } = drives.seed('alice', NAME, 'old')
      expect(await client.getItem(NAME)).toBe('old')
      drives.remove('alice', id)
      if (theirs != null) drives.seed('alice', NAME, theirs)

      const result = await use(client)
      if (leaves == null) expect(result).toBe(theirs)
      expect(drives.filesOf('alice')).toEqual(leaves ?? (theirs == null ? [] : ['db=theirs']))
    })
})

describe('an upload', () => {
  it('goes on from what Drive has when a chunk fails', async () => {
    const failures = {
      'a dropped connection': () => Promise.reject(new TypeError('Network request failed')),
      'a timeout': () => Promise.reject(timedOut(60_000, 'googleDrive')),
      'HTTP 503': (reply: Drives['reply']) => reply({}, 503),
    }
    const cases = [
      { failing: 1, keeps: 0, sent: ['0-3', '*', '0-3', '4-6'] },
      { failing: 1, keeps: 2, sent: ['0-3', '*', '2-5', '6-6'] },
      { failing: 1, keeps: 4, sent: ['0-3', '*', '4-6'] },
      // Only the answer got lost.
      { failing: 2, keeps: 4, sent: ['0-3', '4-6', '*'] },
    ]
    for (const { failing, keeps, sent } of cases)
      await each<(reply: Drives['reply']) => Response | Promise<Response>>(failures, async (fail) => {
        const { drives, upload, ranges } = setup()
        let puts = 0
        drives.state.answer = (call, through) => {
          if (call === 'PUT files') puts += 1
          if (call !== 'PUT files' || puts !== failing) return through()
          drives.state.keeps = keeps
          through()
          drives.state.keeps = Infinity
          return fail(drives.reply)
        }
        const onProgress = jest.fn()
        await upload(FILE, onProgress)
        expect(ranges()).toEqual(sent)
        expect(drives.filesOf('alice')).toEqual(['db=0123456'])
        expect(onProgress).toHaveBeenLastCalledWith(7, 7)
      })
  })

  it('goes by what Drive says it has, until five chunks in a row got it no further', async () => {
    const slow = [1, 0, 0, 0, 0]
    // How many bytes Drive keeps of one chunk after another. After that it keeps them all.
    for (const [keeps, outcome, sent] of [
      [[3, 3], 'done', ['0-3', '3-6', '6-6']],
      [[0], 'done', ['0-3', '4-6']],
      [[...slow, ...slow], 'done', ['0-3', '1-4', '2-5', '6-6']],
      [[...slow, 0], 'UPLOAD_STALLED', ['0-3', '1-4']],
    ] as [number[], string, string[]][]) {
      const { drives, upload, ranges } = setup()
      drives.state.answer = (call, through) => {
        if (call === 'PUT files') drives.state.keeps = keeps.shift() ?? Infinity
        return through()
      }
      expect(await upload().then(() => 'done', (e: CloudSyncError) => e.serverErrorCode)).toBe(outcome)
      expect([...new Set(ranges())]).toEqual(sent)
      expect(drives.filesOf('alice')).toEqual(outcome === 'done' ? ['db=0123456'] : [])
    }
  })

  it('goes on for as long as more arrives, however many chunks fail', async () => {
    const { drives, app, upload } = setup()
    drives.state.answer = (call, through) => {
      drives.state.keeps = 1
      const answer = through()
      // It is another token of the same user, but Drive cannot say so for a moment.
      if (app.token === 'a1') Object.assign(drives.state, { namesNobody: true })
      else drives.state.namesNobody = false
      app.token = 'a2'
      const isChunk = call === 'PUT files' && drives.calls.at(-1)!.call === call && answer.status === 308
      return isChunk && drives.sent().at(-1)?.includes('octet-stream') ? drives.reply({}, 503) : answer
    }
    const onProgress = jest.fn()
    await upload('0123456789', onProgress)
    expect(drives.filesOf('alice')).toEqual(['db=0123456789'])
    expect(onProgress.mock.calls.length).toBeGreaterThan(5)
  })

  it('waits longer after each failure in a row, or as long as Drive says, and gives up after five', async () => {
    for (const [retryAfter, pauses, timeoutMs] of [
      [null, [1, 2, 4, 8]], [null, [1, 1.5, 1.5, 1.5], 1500],
      // Longer than a request may take is too long to keep the app waiting for.
      [60, [60, 60, 60, 60]], [61, []], [61, [61, 61, 61, 61], 0],
    ] as [number | null, number[], number?][]) {
      const { drives, kept, upload } = setup({}, { timeoutMs })
      const times: number[] = []
      drives.state.answer = (call, through) => {
        if (call !== 'PUT files') return through()
        times.push(Date.now())
        return drives.reply({}, 503, retryAfter == null ? {} : { 'Retry-After': String(retryAfter) })
      }
      expect((await failureOf(upload())).code).toBe(ErrorCode.RATE_LIMITED)
      expect(times.slice(1).map((time, i) => Math.round((time - times[i]) / 100) / 10)).toEqual(pauses)
      // The app can come back later.
      expect(kept.size).toBe(1)
    }
  })

  it('does not fail with the first try of any request', async () => {
    for (const request of ['GET about', 'GET files', 'POST files', 'PUT files']) {
      const { drives, kept, upload } = setup({ remove: () => Promise.resolve() })
      let isFirst = true
      drives.state.answer = (call, through) => {
        if (call !== request || !isFirst) return through()
        isFirst = false
        return drives.reply({}, 503)
      }
      await upload()
      expect([isFirst, drives.filesOf('alice')]).toEqual([false, ['db=0123456']])
      // With this it could have been taken up again.
      expect(kept.get(NAME)?.accountId).toBe('alice')
    }
  })

  it('is done when Drive says so, and not with the last byte', async () => {
    for (const [file, sent] of [[FILE, ['0-3', '4-6', '*']], ['', ['*']]] as const)
      for (const [times, outcome] of [[2, 'done'], [Infinity, 'UPLOAD_STALLED']] as const) {
        const { drives, kept, upload, ranges } = setup()
        let left: number = times
        drives.state.answer = (call, through) => {
          const answer = through()
          if (call !== 'PUT files' || answer.status === 308 || left === 0) return answer
          left -= 1
          return drives.reply('', 308, file === '' ? {} : { Range: `bytes=0-${file.length - 1}` })
        }
        expect(await upload(file).then(() => 'done', (e: CloudSyncError) => e.serverErrorCode)).toBe(outcome)
        // Asked, and nothing sent twice.
        expect([...new Set(ranges())]).toEqual(sent)
        // The next one would come to a stop at the same place.
        expect(kept.size).toBe(0)
      }
  })

  it('sends the file and the token to Google and nobody else', async () => {
    const session = 'upload/drive/v3/files?upload_id=1'
    const trusted = [`https://www.googleapis.com/${session}`, `https://content.googleapis.com/${session}`]
    for (const url of [
      ...trusted, `https://evil.example/${session}`, `https://www.googleapis.com.evil.example/${session}`,
      `http://www.googleapis.com/${session}`, 'https://content.googleapis.com/drive/v3/files?upload_id=1', null,
    ]) {
      const { drives, upload, ranges } = setup()
      drives.state.answer = (call, through) => {
        const answer = through()
        return call === 'POST files' ? drives.reply('', 200, url == null ? {} : { Location: url }) : answer
      }
      const outcome = await upload().then(() => 'done', (e: CloudSyncError) => e.serverErrorCode ?? e.code)
      expect([url, outcome, ranges()]).toEqual(trusted.includes(url!)
        ? [url, 'done', ['0-3', '4-6']]
        : [url, url == null ? ErrorCode.UNKNOWN : 'UNTRUSTED_URL', []])
      expect(drives.calls.filter(({ call }) => call === 'POST files')).toHaveLength(1)
    }
  })

  it('is known to be of this device', async () => {
    const { drives, launch } = setup()
    const client = launch()
    let token = await client.getStartPageToken()
    const news = async (): Promise<string[]> => {
      const { names, nextToken } = await client.pollChanges(token)
      token = nextToken
      return names
    }
    for (const text of [FILE, 'over it']) {
      await client.uploadFile(NAME, sourceOf(text))
      expect(await news()).toEqual([])
      drives.calls.length = 0
      expect(await client.getItem(NAME)).toBe(text)
      const { id } = drives.fileOf('alice', NAME)
      expect(drives.calls.map(c => c.call)).toEqual([`GET ${id}`])
    }
    drives.put('alice', drives.fileOf('alice', NAME).id, NAME, 'theirs')
    expect(await news()).toEqual([NAME])
  })

  it('does not keep the app from hearing of other devices, however long it takes', async () => {
    const { drives, launch } = setup()
    const client = launch()
    const { id } = drives.seed('alice', NAME, 'before')
    const token = await client.getStartPageToken()
    const { size, read } = sourceOf(FILE)
    const uploading = client.uploadFile(NAME, {
      size,
      read: async (start, length) => {
        await wait(1_800_000)
        return await read(start, length)
      },
    })
    drives.put('alice', id, NAME, 'theirs')
    drives.seed('alice', 'other', '1')
    const asked = Date.now()
    expect((await client.pollChanges(token)).names).toEqual([NAME, 'other'])
    expect(Date.now() - asked).toBeLessThan(30_000)
    await uploading
    expect(drives.valuesOf('alice')[NAME]).toBe(FILE)
  })

  it('works all the same where the app cannot remember it', async () => {
    const never = (): Promise<never> => new Promise(() => undefined)
    await each<Partial<GoogleDriveSessionStore>>({
      'cannot be read': { get: broken },
      'cannot be written': { set: broken },
      'cannot be cleaned up': { remove: broken },
      'never answers': { get: never, set: never, remove: never },
    }, async (faults) => {
      const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined)
      const { drives, upload } = setup(faults, { timeoutMs: 100 })
      await upload()
      expect(drives.filesOf('alice')).toEqual(['db=0123456'])
      expect([...new Set(logged.mock.calls.map(([text]: unknown[]) => text))])
        .toEqual(Object.keys(faults).map(what => `[RNCloudSync] sessionStore.${what} failed.`))
    })
  })
})

describe('an upload that the app did not live to finish', () => {
  /** It ends with the second chunk, whether that has `arrived` or not. */
  async function interrupted({ arrived = false } = {}) {
    const all = setup()
    const { drives, upload } = all
    let puts = 0
    drives.state.answer = (call, through) => {
      if (call === 'PUT files') puts += 1
      if (puts < 2) return through()
      if (arrived) through()
      return drives.reply({ error: { errors: [{ reason: 'storageQuotaExceeded' }] } }, 403)
    }
    // Any failure that does not pass will do.
    expect((await failureOf(upload())).code).toBe(ErrorCode.QUOTA_EXCEEDED)
    drives.state.answer = null
    return all
  }

  it('goes on where it stopped, also in chunks of another size', async () => {
    const { drives, kept, launch, ranges } = await interrupted()
    expect(ranges()).toEqual(['0-3', '4-6'])
    expect(kept.get(NAME)).toEqual({
      sessionUrl: `${SESSIONS}1`, size: 7, hashedBytes: 7, hash: expect.any(Number) as number, accountId: 'alice',
    })
    const onProgress = jest.fn()
    await launch(100).uploadFile(NAME, sourceOf(FILE, 1), onProgress)
    const session = 'PUT upload/drive/v3/files?uploadType=resumable&upload_id=1'
    expect(drives.sent()).toEqual([
      'GET drive/v3/about?fields=user(permissionId)',
      `${session} | content-range: bytes */7`,
      `${session} | content-range: bytes 4-6/7 | content-type: application/octet-stream | 456`,
    ])
    expect(drives.filesOf('alice')).toEqual(['db=0123456'])
    expect(onProgress.mock.calls).toEqual([[7, 7]])
    expect(kept.size).toBe(0)
  })

  it('is sent again when all of it has arrived, as another device may have saved something else since', async () => {
    await each<(drives: Drives, id: string) => unknown>({
      'still there': () => undefined,
      'deleted': (drives, id) => drives.remove('alice', id),
      'replaced': (drives, id) => {
        drives.remove('alice', id)
        drives.seed('alice', NAME, 'ABCDEFG')
      },
      'overwritten': (drives, id) => drives.put('alice', id, NAME, 'other'),
      'overwritten with as many bytes': (drives, id) => drives.put('alice', id, NAME, 'ABCDEFG'),
    }, async (since) => {
      const { drives, kept, upload, ranges } = await interrupted({ arrived: true })
      since(drives, drives.fileOf('alice', NAME).id)
      ranges()
      await upload()
      expect(ranges()).toEqual(['*', '0-3', '4-6'])
      expect(drives.filesOf('alice')).toEqual(['db=0123456'])
      expect(kept.size).toBe(0)
    })
  })

  it('stays where it is when nobody can say anything about it for now', async () => {
    for (const request of ['GET about', 'PUT files']) {
      const { drives, kept, upload, ranges } = await interrupted()
      const session = kept.get(NAME)
      drives.state.answer = (call, through) => call === request ? drives.reply({}, 503) : through()
      expect((await failureOf(upload())).code).toBe(ErrorCode.RATE_LIMITED)
      expect(kept.get(NAME)).toEqual(session)
      drives.state.answer = null
      ranges()
      await upload()
      expect(ranges()).toEqual(['*', '4-6'])
      expect(drives.filesOf('alice')).toEqual(['db=0123456'])
    }
  })

  it('is begun anew where it may not be the same, and its session left alone', async () => {
    const elsewhere = (sessionUrl: string) => ({ record: { sessionUrl } })
    await each<{ file?: string; user?: 'bob'; record?: Partial<GoogleDriveUploadSession> }>({
      'a file edited in place': { file: '0x23456' },
      'a file that has grown': { file: '01234567' },
      'another user': { user: 'bob' },
      'a user nobody noted': { record: { accountId: undefined } },
      // What it was there for is not known, so nobody can say that it fits. The hash is that of no bytes.
      'more in Drive than was noted': { record: { hashedBytes: 0, hash: 0x811c9dc5 } },
      'a note that was damaged': { record: { hashedBytes: NaN, hash: 0x811c9dc5 } },
      'a session elsewhere': elsewhere('https://evil.example/upload/?upload_id=1'),
      'no session at all': { record: { sessionUrl: undefined } },
      'a session that Drive has forgotten': elsewhere(`${SESSIONS}99`),
    }, async ({ file = FILE, user = 'alice', record }) => {
      const { drives, app, kept, upload } = await interrupted()
      kept.set(NAME, { ...kept.get(NAME)!, ...record })
      app.token = user === 'bob' ? 'b1' : 'a1'
      drives.sent()
      await upload(file)
      expect(drives.filesOf(user)).toEqual([`db=${file}`])
      if (user === 'bob') expect(drives.filesOf('alice')).toEqual([])
      // Whether Drive has more can only be told by asking.
      expect(drives.sent().filter(line => /upload_id=1\b/.test(line))).toHaveLength(record?.hashedBytes === 0 ? 1 : 0)
      expect(kept.size).toBe(0)
    })
  })

  it('is forgotten when the file is written or removed by other means', async () => {
    await each<(client: Client) => Promise<void>>({
      setItem: c => c.setItem(NAME, 'v'),
      setItems: c => c.setItems([[NAME, 'v'], ['other', 'v']]),
      removeItem: c => c.removeItem(NAME),
      removeItems: c => c.removeItems([NAME]),
    }, async (change) => {
      const { kept, launch } = await interrupted()
      expect(kept.size).toBe(1)
      await change(launch())
      expect(kept.size).toBe(0)
    })
  })
})

it('a transfer stops when it is cancelled, and an upload is not taken up again', async () => {
  await each<Partial<GoogleDriveSessionStore>>({
    'a storage that works': {}, 'one that cannot be cleaned up': { remove: broken },
  }, async (faults) => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined)
    const { drives, kept, launch, upload, ranges } = setup(faults)
    const codeOf = async (work: Promise<unknown>): Promise<string> => (await failureOf(work)).code
    let app = new AbortController()
    const cancel = (): void => app.abort()
    cancel()
    expect(await codeOf(upload(FILE, undefined, app.signal))).toBe(ErrorCode.CANCELLED)
    expect(await codeOf(downloaded(launch(), undefined, app.signal))).toBe(ErrorCode.CANCELLED)
    expect(drives.calls).toEqual([])

    app = new AbortController()
    expect(await codeOf(upload(FILE, cancel, app.signal))).toBe(ErrorCode.CANCELLED)
    expect(ranges()).toEqual(['0-3'])
    expect(kept.size).toBe(faults.remove == null ? 0 : 1)

    app = new AbortController()
    drives.seed('alice', NAME, FILE)
    expect(await codeOf(downloaded(launch(), cancel, app.signal))).toBe(ErrorCode.CANCELLED)
    expect(drives.sent().filter(line => line.includes('range: '))).toHaveLength(1)
  })
})

it('a cancel does not wait for what is under way, be it a request or a pause', async () => {
  const transfers = {
    upload: { stages: ['GET about', 'GET files', 'PATCH :id', 'PUT files', 'a pause'], chunk: 'PUT files' },
    download: { stages: ['GET files', 'GET :id', 'GET range', 'a pause'], chunk: 'GET range' },
  }
  for (const [kind, { stages, chunk }] of Object.entries(transfers))
    for (const stage of stages) {
      const { drives, launch, upload } = setup()
      const { id } = drives.seed('alice', NAME, FILE)
      const app = new AbortController()
      drives.state.answer = (call, through, url) => {
        const what = url.searchParams.get('alt') === 'media' ? 'GET range' : call.replace(id, ':id')
        if (stage === 'a pause') return what === chunk ? drives.reply({}, 503) : through()
        return what === stage ? new Promise(() => undefined) : through()
      }
      setTimeout(() => app.abort(), 500)
      const since = Date.now()
      const work = kind === 'upload'
        ? upload(FILE, undefined, app.signal)
        : downloaded(launch(), undefined, app.signal)
      expect([kind, stage, (await failureOf(work)).code]).toEqual([kind, stage, ErrorCode.CANCELLED])
      expect(Date.now() - since).toBe(500)
      const asked = drives.calls.length
      await wait(60_000)
      expect(drives.calls).toHaveLength(asked)
    }
})

describe('a download', () => {
  it('is of one version, also when the file is replaced meanwhile', async () => {
    const versions = { 'as long': 'ABCDEFG', 'longer': 'ABCDEFGHIJ', 'shorter': 'AB', 'empty': '' }
    for (const first of [FILE, '01'])
      for (const range of [1, 2])
        await each(versions, async (next) => {
          const { drives, launch } = setup()
          const { id } = drives.seed('alice', NAME, first)
          let ranges = 0
          drives.state.answer = (_, through, url) => {
            if (url.searchParams.get('alt') === 'media') ranges += 1
            if (ranges === range) {
              ranges += 1
              drives.put('alice', id, NAME, next)
            }
            return through()
          }
          // The small one is there at once, before a second range could be asked for.
          expect(await downloaded(launch())).toBe(first === '01' && range === 2 ? first : next)
        })
  })

  it('is given up on when the file never stays the same', async () => {
    const { drives, launch } = setup()
    const { id } = drives.seed('alice', NAME, FILE)
    let versions = 0
    drives.state.answer = (_, through, url) => {
      if (url.searchParams.get('alt') === 'media') versions += 1
      drives.put('alice', id, NAME, String(versions).repeat(7))
      return through()
    }
    expect(await failureOf(downloaded(launch())))
      .toMatchObject({ code: ErrorCode.CONFLICT, serverErrorCode: 'CHANGED_DURING_DOWNLOAD' })
    // Three times two ranges.
    expect(versions).toBe(6)
  })

  it('starts over with the file that another device has put in the place of this one', async () => {
    // The request with which it is found to be gone: the first look at it, a range, or the last look.
    for (const gone of [1, 2, 3, 4])
      for (const theirs of [null, 'ABCDEFG']) {
        const { drives, launch } = setup()
        const { id } = drives.seed('alice', NAME, FILE)
        let requests = 0
        drives.state.before = (call) => {
          if (call !== `GET ${id}`) return
          requests += 1
          if (requests !== gone) return
          drives.remove('alice', id)
          if (theirs != null) drives.seed('alice', NAME, theirs)
        }
        expect(await downloaded(launch())).toBe(theirs)
      }
  })

  it('asks for less at a time where a range takes too long', async () => {
    const KIB = 1024
    const { drives, launch } = setup({}, { timeoutMs: 1000 })
    drives.seed('alice', NAME, 'x'.repeat(1100 * KIB))
    const ranges: string[] = []
    drives.state.answer = (_, through, url) => {
      const range = /range: bytes=(\d+)-(\d+)/.exec(drives.sent().at(-1)!)
      if (range == null || url.searchParams.get('alt') !== 'media') return through()
      const [from, to] = [Number(range[1]), Number(range[2]) + 1]
      ranges.push(`${from / KIB} to ${to / KIB}`)
      return to - from > 256 * KIB ? new Promise(() => undefined) : through()
    }
    let size = 0
    const write = (piece: FilePiece): Promise<void> => Promise.resolve(void (size += lengthOf(piece)))
    expect(await launch(1024 * KIB).downloadFile(NAME, { write })).toBe(true)
    expect(size).toBe(1100 * KIB)
    expect(ranges).toEqual([
      '0 to 1024', '0 to 512', '0 to 256', '256 to 512', '512 to 768', '768 to 1024', '1024 to 1100',
    ])
  })

  it('asks again for a range that failed, and takes nothing that is not the range', async () => {
    // What is said to one request for a range after another. After that, and for null, it is what Drive says.
    await each<{ says: (string | number | [part: string, size: number] | null)[]; gets: string }>({
      'a passing failure': { says: [503], gets: FILE },
      'four of them in a row': { says: [null, 503, 503, 503, 503], gets: FILE },
      'one that does not pass': { says: [null, 503, 503, 503, 503, 503], gets: ErrorCode.RATE_LIMITED },
      'a refusal': { says: [400], gets: ErrorCode.UNKNOWN },
      'the whole file for its start': { says: [FILE], gets: FILE },
      'the whole file for its end': { says: [null, FILE], gets: ErrorCode.UNKNOWN },
      'more than the range, but not all': { says: ['01234'], gets: ErrorCode.UNKNOWN },
      'nothing': { says: [''], gets: ErrorCode.UNKNOWN },
      // By the time that is checked the file is what it was at the start.
      'a range of another version': { says: [['ABCD', 9]], gets: FILE },
    }, async ({ says, gets }) => {
      const { drives, launch } = setup()
      drives.seed('alice', NAME, FILE)
      drives.state.answer = (_, through, url) => {
        const said = url.searchParams.get('alt') === 'media' ? says.shift() : null
        if (said == null) return through()
        if (Array.isArray(said)) return drives.reply(said[0], 206, { 'Content-Range': `bytes 0-3/${said[1]}` })
        return typeof said === 'number' ? drives.reply({}, said) : drives.reply(said)
      }
      expect(await downloaded(launch()).catch((e: CloudSyncError) => e.code)).toBe(gets)
    })
  })

  it('looks at a file of one chunk once, and at none whose size makes no sense', async () => {
    const { drives, launch } = setup()
    const file = drives.seed('alice', NAME, '0123')
    expect(await downloaded(launch())).toBe('0123')
    expect(drives.calls.splice(0).map(c => c.call)).toEqual(['GET files', `GET ${file.id}`, `GET ${file.id}`])
    for (const size of ['lots', '-1', '1.5']) {
      Object.assign(file, { size })
      const write = jest.fn()
      expect((await failureOf(launch().downloadFile(NAME, { write }))).code).toBe(ErrorCode.UNKNOWN)
      expect(write).not.toHaveBeenCalled()
      expect(drives.calls.splice(0)).toHaveLength(2)
    }
  })
})
