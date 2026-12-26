import { configureCloudKit, configureGoogleDriveFiles, __resetConfig } from '../config'
import { type CloudSyncError, ErrorCode } from '../errors'
import { base64ToBytes, bytesToBase64 } from '../internal/base64'
import type { CloudKitRestConfig } from '../internal/cloudKitRest'
import { assets, cloudKit } from '../providers/cloudKit'
import {
  bytesOf, type CloudKitReply, type CloudKitRequest, each, native, onOwnClock, serveCloudKit, textOf, wait,
} from './fakes'

/**
 * Assets where CloudKit is not native: their records are found and written like
 * others, and their bytes go to and come from a host of their own.
 */

onOwnClock()

const MIB = 1024 * 1024
const AVATAR = { recordName: 'avatar', fieldName: 'image' }
const SAVED = { ...AVATAR, fileUri: '/a.png' }
const FETCHED = { ...AVATAR, destinationUri: '/b.png' }
const BYTES = { 'Content-Type': 'application/octet-stream' }
/** What the host says of the bytes it got, which goes on the record. */
const DESCRIPTOR = { fileChecksum: 'c', size: 3, receipt: 'r' }

type Progress = (e: { lengthComputable: boolean; loaded: number; total: number }) => void

/** A transfer to or from the host. The test plays the host. */
class Transfer {
  method = ''
  url = ''
  headers: Record<string, string> = {}
  body?: Uint8Array
  status = 0
  responseType = ''
  responseText = ''
  response?: ArrayBufferLike
  upload: { onprogress?: Progress } = {}
  onprogress?: Progress
  onload?: () => void
  onerror?: () => void
  ontimeout?: () => void
  abort = jest.fn()

  constructor(private readonly onSend: (transfer: Transfer) => void) {}

  open(method: string, url: string): void {
    Object.assign(this, { method, url })
  }

  setRequestHeader(name: string, value: string): void {
    this.headers[name] = value
  }

  /** React Native on Android refuses bytes that do not say what they are. */
  send(body?: Uint8Array): void {
    this.body = body
    if (body != null && this.headers['Content-Type'] == null) this.onerror?.()
    else this.onSend(this)
  }

  /** So many bytes are through, of how many is not always known. */
  move(loaded: number, total?: number): void {
    const report = this.method === 'POST' ? this.upload.onprogress : this.onprogress
    report?.({ lengthComputable: total != null, loaded, total: total ?? 0 })
  }

  end(answer: { status?: number; responseText?: string; response?: ArrayBufferLike } = {}): void {
    Object.assign(this, { status: 200, ...answer })
    this.onload?.()
  }
}

const globals = globalThis as { XMLHttpRequest?: unknown }

/** An Android phone with a file of three bytes, and a user whose record has an asset. */
function setUp(
  host: (transfer: Transfer) => void,
  answer: (request: CloudKitRequest) => CloudKitReply | undefined = () => undefined,
  config: Partial<CloudKitRestConfig> = {}
) {
  native.setPlatform('android')
  const transfers: Transfer[] = []
  globals.XMLHttpRequest = function XMLHttpRequest() {
    const transfer = new Transfer(host)
    transfers.push(transfer)
    return transfer
  }
  const image = { value: { downloadURL: 'https://download.example/${f}?key=1' } }
  const server = serveCloudKit(request => answer(request) ?? (request.path === '/records/lookup'
    ? { json: { records: [{ recordName: 'avatar', fields: { image } }] } }
    : undefined), config)
  configureCloudKit(server.config)

  const files = new Map([['/a.png', bytesOf('abc')]])
  /** The size of each piece that was written. */
  const pieces: number[] = []
  const adapter = {
    statSize: (uri: string) => Promise.resolve(files.get(uri)!.length),
    readChunk: (uri: string, position: number, length: number) =>
      Promise.resolve(bytesToBase64(files.get(uri)!.subarray(position, position + length))),
    writeChunk: (uri: string, base64: string) => {
      files.delete(uri)
      return adapter.appendChunk(uri, base64)
    },
    appendChunk: (uri: string, base64: string) => {
      const piece = base64ToBytes(base64)
      pieces.push(piece.length)
      files.set(uri, Uint8Array.from(Buffer.concat([files.get(uri) ?? bytesOf(''), piece])))
      return Promise.resolve()
    },
  }
  configureGoogleDriveFiles(adapter)
  return { ...server, transfers, files, pieces, adapter }
}

const outcome = (work: Promise<unknown>): Promise<unknown> => work.then(() => 'done', (e: CloudSyncError) => e)
const uploaded = (transfer: Transfer): void =>
  transfer.end({ responseText: JSON.stringify({ singleFile: DESCRIPTOR }) })
const progress = (bytesTransferred: number, bytesTotal: number): object => ({ ...AVATAR, bytesTransferred, bytesTotal })

afterEach(() => {
  delete globals.XMLHttpRequest
  native.reset()
  __resetConfig()
})

it('an asset is uploaded and then put on its record, with its size for the progress of a download', async () => {
  const { requests, transfers } = setUp((transfer) => {
    transfer.move(1, 3)
    transfer.move(2)
    uploaded(transfer)
  })
  const seen: unknown[] = []
  const unsubscribe = assets.onProgress(e => seen.push(e))
  await assets.save(SAVED)
  unsubscribe()
  await assets.save({ ...SAVED, recordType: 'Photo' })

  expect(seen).toEqual([progress(1, 3), progress(3, 3)])
  expect(transfers).toMatchObject([1, 2].map(() =>
    ({ method: 'POST', url: 'https://upload.example/asset', body: bytesOf('abc'), headers: BYTES })))
  const record = { recordName: 'avatar', fields: { image: { value: DESCRIPTOR }, image__size: { value: 3 } } }
  // In the default zone, not in that of the key-value records.
  expect(requests.map(({ path, body }) => [path, body])).toEqual(['KVBlob', 'Photo'].flatMap(recordType => [
    ['/assets/upload', { tokens: [{ recordType, ...AVATAR }] }],
    ['/records/modify', {
      atomic: true, operations: [{ operationType: 'forceUpdate', record: { recordType, ...record } }],
    }],
  ]))
})

it('an asset is downloaded to the file asked for, in pieces of at most 4 MiB', async () => {
  for (const expected of [[3], [4 * MIB], [4 * MIB, 4 * MIB, 5]]) {
    const size = expected.reduce((a, b) => a + b)
    const bytes = new Uint8Array(size)
    for (let i = 0; i < size; i += 997) bytes[i] = i % 251
    const { requests, transfers, files, pieces } = setUp((transfer) => {
      transfer.move(1, size)
      transfer.move(2)
      transfer.end({ response: bytes.buffer })
    })
    const seen: unknown[] = []
    const unsubscribe = assets.onProgress(e => seen.push(e))
    expect(await assets.fetch(FETCHED)).toBe('/b.png')
    unsubscribe()

    expect(requests.map(({ path, body }) => [path, body]))
      .toEqual([['/records/lookup', { records: [{ recordName: 'avatar' }] }]])
    // CloudKit leaves the name of the file to fill in.
    expect(transfers).toMatchObject([
      { method: 'GET', url: 'https://download.example/image?key=1', responseType: 'arraybuffer' },
    ])
    expect(seen).toEqual([progress(1, size), progress(size, size)])
    expect(pieces).toEqual(expected)
    expect(Buffer.compare(files.get('/b.png')!, bytes)).toBe(0)
  }
})

it('an asset is written to no file when somebody else has signed in by the time it is here', async () => {
  const app = { token: 'a' }
  const { files } = setUp((transfer) => {
    app.token = 'b'
    transfer.end({ response: bytesOf('of a').buffer })
  }, undefined, { getAuthToken: () => app.token })
  expect(await outcome(assets.fetch(FETCHED))).toMatchObject({ code: ErrorCode.CANCELLED })
  expect([...files.keys()]).toEqual(['/a.png'])
})

it('only a whole file is uploaded, however little of it the app reads at a time', async () => {
  const { transfers, requests, files, adapter } = setUp(uploaded)
  files.set('/a.png', bytesOf('0123456'))
  const { readChunk } = adapter
  adapter.readChunk = (uri, position, length) => readChunk(uri, position, Math.min(length, 3))
  await assets.save(SAVED)
  expect(transfers.map(({ body }) => textOf(body!))).toEqual(['0123456'])

  // It has got shorter since it was measured, or was not there to be measured.
  requests.length = 0
  for (const size of [8, undefined]) {
    adapter.statSize = () => Promise.resolve(size!)
    expect(await outcome(assets.save(SAVED))).toMatchObject({ code: ErrorCode.UNKNOWN, provider: 'cloudKit' })
  }
  expect(requests).toEqual([])
})

it('an asset that is not there is null, and one on a record of another type is refused unless named', async () => {
  const image = { value: { downloadURL: 'https://download.example/a' } }
  const photo = { recordName: 'avatar', recordType: 'Photo', fields: { image } }
  await each<[record: object, expected: string | null]>({
    'no record': [{ recordName: 'avatar', serverErrorCode: 'NOT_FOUND' }, null],
    'no such field': [{ recordName: 'avatar', fields: { other: { value: DESCRIPTOR } } }, null],
    'no address': [{ recordName: 'avatar', fields: { image: { value: DESCRIPTOR } } }, null],
    'an odd address': [{ recordName: 'avatar', fields: { image: { value: { downloadURL: 1 } } } }, null],
    'another type': [photo, ErrorCode.INVALID_KEY],
  }, async ([record, expected]) => {
    const { transfers, files } = setUp(() => {}, () => ({ json: { records: [record] } }))
    expect(await assets.fetch(FETCHED).catch((e: CloudSyncError) => e.code)).toBe(expected)
    expect(transfers).toEqual([])
    expect([...files.keys()]).toEqual(['/a.png'])
  })
  setUp(transfer => transfer.end({ response: new ArrayBuffer(1) }), () => ({ json: { records: [photo] } }))
  expect(await assets.fetch({ ...FETCHED, recordType: 'Photo' })).toBe('/b.png')
})

it('a transfer that fails says how, writes nothing, and has nothing to do with the sign-in', async () => {
  const isPassing = (status: number): boolean => [429, 500, 502, 503, 504].includes(status)
  const statuses = [0, 300, 401, 404, 421, 429, 500, 501, 502, 503, 504, 505]
  await each<[(transfer: Transfer) => void, object]>({
    ...Object.fromEntries(statuses.map(status => [`HTTP ${status}`, [
      (transfer: Transfer) => transfer.end({ status }),
      { code: isPassing(status) ? ErrorCode.RATE_LIMITED : ErrorCode.UNKNOWN, serverErrorCode: `HTTP_${status}` },
    ]])),
    'no connection': [transfer => transfer.onerror?.(), { code: ErrorCode.NETWORK_UNAVAILABLE }],
  }, async ([host, expected]) => {
    const onAuthExpired = jest.fn()
    const { paths, files } = setUp(host, undefined, { onAuthExpired })
    expect(await outcome(assets.save(SAVED))).toMatchObject(expected)
    expect(await outcome(assets.fetch(FETCHED))).toMatchObject(expected)
    expect(paths()).toEqual(['/assets/upload', '/records/lookup'])
    expect([...files.keys()]).toEqual(['/a.png'])
    expect(onAuthExpired).not.toHaveBeenCalled()
    expect(await cloudKit.isAvailable()).toBe(true)
  })

  // The host may answer well and still not say what has become of the bytes, or CloudKit not say where they go.
  for (const responseText of ['', '{}']) {
    const { paths } = setUp(transfer => transfer.end({ responseText }))
    expect(await outcome(assets.save(SAVED))).toMatchObject({ code: ErrorCode.UNKNOWN })
    expect(paths()).toEqual(['/assets/upload'])
  }
  const { transfers } = setUp(uploaded, () => ({ json: { tokens: [] } }))
  expect(await outcome(assets.save(SAVED))).toMatchObject({ code: ErrorCode.UNKNOWN })
  expect(transfers).toEqual([])
})

it('a transfer is given up when nothing moves for thirty seconds, however long it takes otherwise', async () => {
  await each<() => Promise<unknown>>({
    upload: () => assets.save(SAVED),
    download: () => assets.fetch(FETCHED),
  }, async (start) => {
    const { transfers } = setUp(() => {})
    for (const moves of [0, 5]) {
      const stalled = outcome(start())
      for (let loaded = 0; loaded < moves; loaded += 1) {
        await wait(29_999)
        transfers.at(-1)!.move(loaded)
      }
      await wait(29_999)
      expect(transfers.at(-1)!.abort).not.toHaveBeenCalled()
      await wait(1)
      expect(await stalled).toMatchObject({ code: ErrorCode.TIMEOUT })
      expect(transfers.at(-1)!.abort).toHaveBeenCalledTimes(1)
    }
    const ends: [(transfer: Transfer) => void, string][] = [
      // The system may say so first.
      [transfer => transfer.ontimeout?.(), ErrorCode.TIMEOUT],
      [transfer => transfer.onerror?.(), ErrorCode.NETWORK_UNAVAILABLE],
      [transfer => transfer.end({ status: 404 }), ErrorCode.UNKNOWN],
    ]
    for (const [end, code] of ends) {
      const ended = outcome(start())
      await wait(0)
      end(transfers.at(-1)!)
      expect(await ended).toMatchObject({ code })
    }
    // Nothing is left to run out after the end.
    expect(jest.getTimerCount()).toBe(0)

    // Neither is a limit.
    for (const timeoutMs of [0, Infinity]) {
      const patient = setUp(() => {}, undefined, { timeoutMs })
      const ended = outcome(start())
      await wait(3_600_000)
      const [transfer] = patient.transfers
      expect(transfer.abort).not.toHaveBeenCalled()
      transfer.onerror?.()
      expect(await ended).toMatchObject({ code: ErrorCode.NETWORK_UNAVAILABLE })
    }
  })
})

it('a file of more than 15 MiB is refused before anything is sent', async () => {
  const { client, requests, files } = setUp(uploaded)
  const upload = (size: number): Promise<void> => client.uploadAsset('avatar', 'image', new Uint8Array(size))
  const save = (size: number): Promise<void> => {
    files.set('/a.png', new Uint8Array(size))
    return assets.save(SAVED)
  }
  for (const send of [upload, save]) {
    requests.length = 0
    expect(await outcome(send(15 * MIB + 1))).toMatchObject({
      code: ErrorCode.PAYLOAD_TOO_LARGE, limitBytes: 15 * MIB, actualBytes: 15 * MIB + 1,
    })
    expect(requests).toEqual([])
    await send(15 * MIB)
    expect(requests).toHaveLength(2)
  }
})

it('a record is deleted from where the assets are, and one that is not there is as good as deleted', async () => {
  const result = { serverErrorCode: undefined as string | undefined }
  const { requests } = setUp(() => {}, ({ names }) =>
    ({ json: { records: names.map(recordName => ({ recordName, ...result })) } }))
  await assets.remove({ recordName: 'avatar' })
  await assets.remove({ recordName: 'avatar', recordType: 'Photo' })
  expect(requests.map(({ path, body }) => [path, body])).toEqual(['KVBlob', 'Photo'].map(recordType => [
    '/records/modify',
    { atomic: true, operations: [{ operationType: 'forceDelete', record: { recordType, recordName: 'avatar' } }] },
  ]))
  result.serverErrorCode = 'NOT_FOUND'
  await assets.remove({ recordName: 'avatar' })
  result.serverErrorCode = 'ACCESS_DENIED'
  expect(await outcome(assets.remove({ recordName: 'avatar' })))
    .toMatchObject({ code: ErrorCode.CONTAINER_MISCONFIGURED, serverErrorCode: 'ACCESS_DENIED' })
})

it('what is missing or only works natively is refused before anything is sent', async () => {
  const { config, requests } = setUp(() => {})
  const zoneName = 'Photos'
  const refused = async (...calls: (() => Promise<unknown>)[]): Promise<unknown[]> => {
    const errors = await Promise.all(calls.map(call => outcome(call())))
    return errors.map(e => (e as CloudSyncError).code)
  }
  const secret = { ...SAVED, ...FETCHED, recordName: 'rncs-enc.secret' }
  const secrets = [() => assets.save(secret), () => assets.fetch(secret), () => assets.remove(secret)]
  const { INVALID_KEY, UNSUPPORTED_PLATFORM, CONTAINER_MISCONFIGURED } = ErrorCode

  // The records of the encrypted provider are not for this one, on any platform.
  expect(await refused(...secrets)).toEqual([INVALID_KEY, INVALID_KEY, INVALID_KEY])
  expect(await refused(
    () => assets.save({ ...SAVED, zoneName }),
    () => assets.fetch({ ...FETCHED, zoneName }),
    () => assets.remove({ recordName: 'avatar', zoneName }),
    // Nor is there a temporary directory to put it in.
    () => assets.fetch(AVATAR)
  )).toEqual([1, 2, 3, 4].map(() => UNSUPPORTED_PLATFORM))
  // Nor anything to stop a transfer with.
  expect(await assets.cancel(AVATAR)).toBe(false)

  __resetConfig()
  const calls = [() => assets.save(SAVED), () => assets.fetch(FETCHED), () => assets.remove(AVATAR)]
  expect(await refused(...calls)).toEqual(calls.map(() => CONTAINER_MISCONFIGURED))
  for (const call of calls) await expect(call()).rejects.toThrow('configureCloudKit')
  configureCloudKit(config)
  expect(await refused(calls[0])).toEqual([CONTAINER_MISCONFIGURED])
  await expect(calls[0]()).rejects.toThrow('configureGoogleDriveFiles')
  expect(requests).toEqual([])

  native.setPlatform('ios')
  expect(await refused(...secrets)).toEqual([INVALID_KEY, INVALID_KEY, INVALID_KEY])
  for (const call of ['ckSaveAsset', 'ckFetchAsset', 'ckDeleteRecord'])
    expect(native.module[call]).not.toHaveBeenCalled()
})
