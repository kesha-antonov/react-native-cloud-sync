import { GoogleDriveClient } from '../internal/googleDriveRest'
import type {
  DriveChunkSink, DriveChunkSource, GoogleDriveSessionStore, GoogleDriveUploadSession,
} from '../internal/googleDriveRest'
import { ErrorCode } from '../errors'
import type { AbortLike } from '../internal/timeout'

interface Call { url: string; method: string; headers: Headers; body: unknown }

interface ScriptedReply {
  status?: number
  json?: unknown
  headers?: Record<string, string>
  arrayBuffer?: ArrayBuffer
  /** Throw instead of resolving - simulates a dropped connection. */
  networkError?: boolean
}

/** A Drive stub driven by a queue of replies, one per request. */
function makeClient(
  replies: ScriptedReply[],
  chunkBytes?: number,
  sessionStore?: GoogleDriveSessionStore,
  account = 'acc'
) {
  const calls: Call[] = []
  let i = 0

  const fetchImpl = ((url: string, init: RequestInit) => {
    // Whose account it is gets asked besides the scripted exchange.
    if (url.includes('/about?'))
      return Promise.resolve({
        ok: true, status: 200, headers: new Headers(), json: () => Promise.resolve({ user: { permissionId: account } }),
      } as unknown as Response)
    const reply = replies[Math.min(i, replies.length - 1)]
    i += 1
    calls.push({ url, method: init.method ?? 'GET', headers: new Headers(init.headers), body: init.body })

    if (reply.networkError) return Promise.reject(new Error('network drop'))

    const status = reply.status ?? 200
    return Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers(reply.headers ?? {}),
      json: () => Promise.resolve(reply.json ?? {}),
      text: () => Promise.resolve(JSON.stringify(reply.json ?? {})),
      arrayBuffer: () => Promise.resolve(reply.arrayBuffer ?? new ArrayBuffer(0)),
    } as unknown as Response)
  }) as unknown as typeof fetch

  const client = new GoogleDriveClient({ getAccessToken: () => 'access-token', fetchImpl, chunkBytes, sessionStore })
  return { client, calls }
}

/** An in-memory stand-in for the host's persistence, shared across `makeClient`
 *  calls to simulate a session surviving a fresh `GoogleDriveClient` instance -
 *  i.e. a process restart. */
function memorySessionStore(): GoogleDriveSessionStore & { data: Map<string, GoogleDriveUploadSession> } {
  const data = new Map<string, GoogleDriveUploadSession>()
  return {
    data,
    get: name => Promise.resolve(data.get(name) ?? null),
    set: (name, session) => {
      data.set(name, session)
      return Promise.resolve()
    },
    remove: (name) => {
      data.delete(name)
      return Promise.resolve()
    },
  }
}

/** A persisted session for a file with these contents, all of them sent. */
function session(sessionUrl: string, bytes: Iterable<number>): GoogleDriveUploadSession {
  const all = [...bytes]
  const hash = all.reduce((h, b) => Math.imul(h ^ b, 0x01000193), 0x811c9dc5) >>> 0
  return { sessionUrl, size: all.length, hashedBytes: all.length, hash, accountId: 'acc' }
}

/** A signal a test can flip mid-transfer, without wiring up a real AbortController. */
function fakeSignal(): AbortLike & { abort: () => void } {
  const state = { aborted: false }
  return {
    get aborted() { return state.aborted },
    addEventListener: () => {},
    removeEventListener: () => {},
    abort: () => { state.aborted = true },
  }
}

/** A source backed by an in-memory byte array, for `uploadFile`. */
function memorySource(bytes: Uint8Array): DriveChunkSource {
  return {
    size: bytes.length,
    read: (start, length) => Promise.resolve(bytes.slice(start, start + length)),
  }
}

/** A sink that reassembles whatever `downloadFile` writes, for assertions. */
function memorySink() {
  const chunks: Uint8Array[] = []
  const sink: DriveChunkSink = {
    write: (bytes) => {
      chunks.push(bytes)
      return Promise.resolve()
    },
  }
  return { sink, bytes: () => Uint8Array.from(chunks.flatMap(c => Array.from(c))) }
}

describe('uploadFile', () => {
  it('creates a new file in one chunk when it fits, and caches the returned id', async () => {
    const { client, calls } = makeClient([
      { json: { files: [] } }, // findFileId: not found
      { headers: { Location: 'https://www.googleapis.com/upload/s/session-1' } }, // initiate
      { status: 200, json: { id: 'new-id' } }, // single PUT, complete
    ])

    const onProgress = jest.fn()
    await client.uploadFile('backup.db', memorySource(Uint8Array.from([1, 2, 3])), onProgress)

    expect(calls[1].method).toBe('POST')
    expect(calls[1].url).toContain('uploadType=resumable')
    expect(calls[2].method).toBe('PUT')
    expect(calls[2].headers.get('Content-Range')).toBe('bytes 0-2/3')
    expect(onProgress).toHaveBeenLastCalledWith(3, 3)
  })

  it('splits a file larger than the chunk size across multiple PUTs', async () => {
    const { client, calls } = makeClient([
      { json: { files: [] } },
      { headers: { Location: 'https://www.googleapis.com/upload/s/session-2' } },
      { status: 308, headers: { Range: 'bytes=0-3' } }, // chunk 1 of 4 bytes: incomplete
      { status: 200, json: { id: 'new-id' } }, // chunk 2: complete
    ], 4 /* chunkBytes */)

    const bytes = Uint8Array.from([0, 1, 2, 3, 4, 5, 6])
    const onProgress = jest.fn()
    await client.uploadFile('big.db', memorySource(bytes), onProgress)

    const puts = calls.filter(c => c.method === 'PUT')
    expect(puts).toHaveLength(2)
    expect(puts[0].headers.get('Content-Range')).toBe('bytes 0-3/7')
    expect(puts[1].headers.get('Content-Range')).toBe('bytes 4-6/7')
    expect(onProgress).toHaveBeenCalledWith(4, 7)
    expect(onProgress).toHaveBeenLastCalledWith(7, 7)
  })

  it('updates an existing file with PATCH, not POST', async () => {
    const { client, calls } = makeClient([
      { json: { files: [{ id: 'existing-id', name: 'backup.db' }] } },
      { headers: { Location: 'https://www.googleapis.com/upload/s/session-3' } },
      { status: 200, json: {} },
    ])

    await client.uploadFile('backup.db', memorySource(Uint8Array.from([9])))

    expect(calls[1].method).toBe('PATCH')
    expect(calls[1].url).not.toContain('fields=id')
  })

  it('recovers a chunk that drops mid-flight by querying the real offset and resuming', async () => {
    const { client, calls } = makeClient([
      { json: { files: [] } },
      { headers: { Location: 'https://www.googleapis.com/upload/s/session-4' } },
      { networkError: true }, // chunk 1 PUT: connection drops
      { status: 308, headers: { Range: 'bytes=0-3' } }, // offset query: server actually got 4 bytes
      { status: 200, json: { id: 'new-id' } }, // resumed PUT from byte 4: complete
    ], 4)

    const bytes = Uint8Array.from([0, 1, 2, 3, 4, 5, 6])
    await client.uploadFile('flaky.db', memorySource(bytes))

    const puts = calls.filter(c => c.method === 'PUT')
    // dropped attempt, offset query, resumed attempt
    expect(puts).toHaveLength(3)
    expect(puts[1].headers.get('Content-Range')).toBe('bytes */7')
    expect(puts[2].headers.get('Content-Range')).toBe('bytes 4-6/7')
  })

  it('propagates a non-retryable failure (e.g. quota) without masking it as a network drop', async () => {
    const { client } = makeClient([
      { json: { files: [] } },
      { headers: { Location: 'https://www.googleapis.com/upload/s/session-5' } },
      // Drive signals quota-exceeded as 403 with this reason - never a 507.
      { status: 403, json: { error: { errors: [{ reason: 'storageQuotaExceeded' }] } } },
    ])

    await expect(
      client.uploadFile('big.db', memorySource(Uint8Array.from([1, 2, 3])))
    ).rejects.toMatchObject({ code: ErrorCode.QUOTA_EXCEEDED })
  })
})

describe('uploadFile session persistence', () => {
  it('survives a fresh client instance: resumes from the real offset instead of restarting', async () => {
    const store = memorySessionStore()
    const bytes = Uint8Array.from([0, 1, 2, 3, 4, 5, 6])

    // "Before restart": the session is started and one chunk lands, then the
    // process dies mid-transfer (modelled here as an unrecoverable failure).
    const before = makeClient([
      { json: { files: [] } }, // findFileId: not found
      { headers: { Location: 'https://www.googleapis.com/upload/s/session-restart' } }, // initiate
      { status: 308, headers: { Range: 'bytes=0-3' } }, // chunk 1 of 4 bytes: accepted
      // simulated crash - never sent, never resolved cleanly. Quota-exceeded
      // (a real 403 + reason, never a 507) stands in for "some unrecoverable
      // failure interrupted the upload".
      { status: 403, json: { error: { errors: [{ reason: 'storageQuotaExceeded' }] } } },
    ], 4, store)

    await expect(
      before.client.uploadFile('resumable.db', memorySource(bytes))
    ).rejects.toMatchObject({ code: ErrorCode.QUOTA_EXCEEDED })

    // The session was persisted before the first chunk went out, and a crash
    // is not a cancel, so it is still there for the next attempt.
    expect(store.data.get('resumable.db')).toEqual(
      session('https://www.googleapis.com/upload/s/session-restart', bytes)
    )

    // "After restart": a brand new client, sharing only the session store.
    const after = makeClient([
      { status: 308, headers: { Range: 'bytes=0-3' } }, // offset query: 4 bytes already landed
      { status: 200, json: { id: 'new-id' } }, // remaining bytes: complete
    ], undefined, store)

    const onProgress = jest.fn()
    await after.client.uploadFile('resumable.db', memorySource(bytes), onProgress)

    // No findFileId, no fresh session - straight to the offset query, then one
    // PUT for the bytes that were never confirmed.
    expect(after.calls).toHaveLength(2)
    expect(after.calls[0].headers.get('Content-Range')).toBe('bytes */7')
    expect(after.calls[1].method).toBe('PUT')
    expect(after.calls[1].headers.get('Content-Range')).toBe('bytes 4-6/7')
    expect(onProgress).toHaveBeenLastCalledWith(7, 7)
    expect(store.data.has('resumable.db')).toBe(false)
  })

  it('discards a persisted session once the upload it describes has finished', async () => {
    const store = memorySessionStore()
    store.data.set('small.db', session('https://www.googleapis.com/upload/s/stale', [1, 2, 3]))

    // The offset query itself reports completion (a 200, not a 308) - the
    // completing chunk's own response is what got lost, not the chunk. After a
    // check that the file is still there, no further PUT should follow.
    const { client, calls } = makeClient([
      { status: 200, json: { id: 'already-there' } },
      { json: { files: [{ id: 'already-there', name: 'small.db' }] } },
      { json: { size: '3' } },
    ], undefined, store)

    const onProgress = jest.fn()
    await client.uploadFile('small.db', memorySource(Uint8Array.from([1, 2, 3])), onProgress)

    expect(calls.map(c => c.method)).toEqual(['PUT', 'GET', 'GET'])
    expect(onProgress).toHaveBeenLastCalledWith(3, 3)
    expect(store.data.has('small.db')).toBe(false)
  })

  it('uploads again when the file a finished session made is gone', async () => {
    const store = memorySessionStore()
    store.data.set('f', session('https://www.googleapis.com/upload/s/done', [1, 2, 3]))
    const { client, calls } = makeClient([
      { status: 200, json: { id: 'removed-since' } },
      { json: { files: [] } }, // no such file any more
      { json: { files: [] } },
      { headers: { Location: 'https://www.googleapis.com/upload/s/again' } },
      { status: 200, json: { id: 'new-id' } },
    ], undefined, store)

    await client.uploadFile('f', memorySource(Uint8Array.from([1, 2, 3])))
    expect(calls.at(-1)).toMatchObject({ method: 'PUT', url: 'https://www.googleapis.com/upload/s/again' })
  })

  it('never resumes a session of another account', async () => {
    const store = memorySessionStore()
    store.data.set('f', session('https://www.googleapis.com/upload/s/of-acc', [1, 2, 3]))
    const { client, calls } = makeClient([
      { json: { files: [] } },
      { headers: { Location: 'https://www.googleapis.com/upload/s/of-bob' } },
      { status: 200, json: { id: 'new-id' } },
    ], undefined, store, 'bob')

    await client.uploadFile('f', memorySource(Uint8Array.from([1, 2, 3])))
    for (const call of calls) expect(call.url).not.toContain('of-acc')
  })

  it('removing the file forgets its unfinished upload', async () => {
    const store = memorySessionStore()
    store.data.set('f', session('https://www.googleapis.com/upload/s/x', [1]))
    await makeClient([{ json: { files: [] } }], undefined, store).client.removeItem('f')
    expect(store.data.size).toBe(0)
  })

  it('gives up on an upload that stops advancing', async () => {
    const { client, calls } = makeClient([
      { json: { files: [] } },
      { headers: { Location: 'https://www.googleapis.com/upload/s/stuck' } },
      { status: 308, headers: { Range: 'bytes=0-1' } },
    ], 2)
    await expect(client.uploadFile('f', memorySource(new Uint8Array(6))))
      .rejects.toMatchObject({ serverErrorCode: 'UPLOAD_STALLED' })
    expect(calls.length).toBeLessThan(10)
  })

  it('ignores a persisted session for a file that has since changed size', async () => {
    const store = memorySessionStore()
    store.data.set('changed.db', session('https://www.googleapis.com/upload/s/old-size', [1, 2, 3, 4, 5]))

    const { client, calls } = makeClient([
      { json: { files: [] } }, // findFileId
      { headers: { Location: 'https://www.googleapis.com/upload/s/new-size' } }, // fresh session
      { status: 200, json: { id: 'new-id' } }, // single PUT, complete
    ], undefined, store)

    await client.uploadFile('changed.db', memorySource(Uint8Array.from([1, 2, 3])))

    // The stale session URI is never touched - every request targets the
    // freshly started one instead.
    for (const call of calls) expect(call.url).not.toContain('old-size')
    expect(store.data.has('changed.db')).toBe(false)
  })

  it('starts over when the file was edited in place, keeping its size', async () => {
    const store = memorySessionStore()
    store.data.set('db', session('https://www.googleapis.com/upload/s/old-content', [1, 2, 3]))

    const { client, calls } = makeClient([
      { json: { files: [] } },
      { headers: { Location: 'https://www.googleapis.com/upload/s/new-content' } },
      { status: 200, json: { id: 'new-id' } },
    ], undefined, store)

    await client.uploadFile('db', memorySource(Uint8Array.from([1, 9, 3])))
    for (const call of calls) expect(call.url).not.toContain('old-content')
  })

  it('discards a persisted session Drive no longer recognises, and starts fresh transparently', async () => {
    const store = memorySessionStore()
    store.data.set('expired.db', session('https://www.googleapis.com/upload/s/expired', [1, 2, 3]))

    const { client, calls } = makeClient([
      { status: 404 }, // offset query against the expired session
      { json: { files: [] } }, // findFileId
      { headers: { Location: 'https://www.googleapis.com/upload/s/fresh' } }, // fresh session
      { status: 200, json: { id: 'new-id' } }, // single PUT, complete
    ], undefined, store)

    await client.uploadFile('expired.db', memorySource(Uint8Array.from([1, 2, 3])))

    expect(calls[0].url).toBe('https://www.googleapis.com/upload/s/expired')
    expect(calls[2].url).toContain('uploadType=resumable')
    expect(store.data.has('expired.db')).toBe(false)
  })

  it('drops the persisted session on an explicit cancel, rather than leaving it for a future resume', async () => {
    const store = memorySessionStore()
    const signal = fakeSignal()

    const { client } = makeClient([
      { json: { files: [] } },
      { headers: { Location: 'https://www.googleapis.com/upload/s/cancel-me' } },
      { status: 308, headers: { Range: 'bytes=0-3' } }, // chunk 1: accepted
    ], 4, store)

    const bytes = Uint8Array.from([0, 1, 2, 3, 4, 5, 6])
    const onProgress = jest.fn(() => signal.abort()) // abort right after chunk 1 lands

    await expect(
      client.uploadFile('cancel-me.db', memorySource(bytes), onProgress, signal)
    ).rejects.toMatchObject({ code: ErrorCode.CANCELLED })

    expect(store.data.has('cancel-me.db')).toBe(false)
  })
})

describe('downloadFile', () => {
  it('resolves false without writing anything when the file does not exist', async () => {
    const { client } = makeClient([{ json: { files: [] } }])
    const { sink, bytes } = memorySink()

    await expect(client.downloadFile('missing.db', sink)).resolves.toBe(false)
    expect(bytes()).toHaveLength(0)
  })

  it('downloads in fixed-size ranges and reassembles them in order', async () => {
    const { client, calls } = makeClient([
      { json: { files: [{ id: 'id-1', name: 'big.db' }] } },
      { json: { size: '7' } }, // fileSize
      { arrayBuffer: Uint8Array.from([0, 1, 2, 3]).buffer }, // bytes 0-3
      { arrayBuffer: Uint8Array.from([4, 5, 6]).buffer }, // bytes 4-6
      { json: { size: '7' } }, // unchanged since
    ], 4)

    const { sink, bytes } = memorySink()
    const onProgress = jest.fn()

    await expect(client.downloadFile('big.db', sink, onProgress)).resolves.toBe(true)
    expect(bytes()).toEqual(Uint8Array.from([0, 1, 2, 3, 4, 5, 6]))

    const gets = calls.filter(c => c.method === 'GET' && c.url.includes('alt=media'))
    expect(gets[0].headers.get('Range')).toBe('bytes=0-3')
    expect(gets[1].headers.get('Range')).toBe('bytes=4-6')
    expect(onProgress).toHaveBeenLastCalledWith(7, 7)
  })

  it('starts over when the file is replaced between chunks', async () => {
    const { client } = makeClient([
      { json: { files: [{ id: 'id-1', name: 'big.db' }] } },
      { json: { size: '4', md5Checksum: 'old' } },
      { arrayBuffer: Uint8Array.from([1, 1]).buffer },
      { arrayBuffer: Uint8Array.from([2, 2]).buffer }, // already the new version
      { json: { size: '4', md5Checksum: 'new' } },
      { arrayBuffer: Uint8Array.from([2, 2]).buffer },
      { arrayBuffer: Uint8Array.from([2, 2]).buffer },
      { json: { size: '4', md5Checksum: 'new' } },
    ], 2)

    let file: number[] = []
    const sink: DriveChunkSink = {
      write: (bytes, isFirstChunk) => {
        file = isFirstChunk ? [...bytes] : [...file, ...bytes]
        return Promise.resolve()
      },
    }
    await expect(client.downloadFile('big.db', sink)).resolves.toBe(true)
    expect(file).toEqual([2, 2, 2, 2])
  })

  it('notices a small file replaced between the size check and the download', async () => {
    const { client } = makeClient([
      { json: { files: [{ id: 'id-1', name: 'f' }] } },
      { json: { size: '2' } },
      { arrayBuffer: Uint8Array.from([7, 7]).buffer, headers: { 'Content-Range': 'bytes 0-1/4' } },
      { json: { size: '4' } },
      { arrayBuffer: Uint8Array.from([7, 7, 7, 7]).buffer, headers: { 'Content-Range': 'bytes 0-3/4' } },
    ])
    let file: number[] = []
    await client.downloadFile('f', {
      write: (bytes, isFirstChunk) => {
        file = isFirstChunk ? [...bytes] : [...file, ...bytes]
        return Promise.resolve()
      },
    })
    expect(file).toEqual([7, 7, 7, 7])
  })

  it('tries a dropped range again', async () => {
    const { client } = makeClient([
      { json: { files: [{ id: 'id-1', name: 'f' }] } },
      { json: { size: '2' } },
      { networkError: true },
      { arrayBuffer: Uint8Array.from([1, 2]).buffer },
    ])
    const { sink, bytes } = memorySink()
    await expect(client.downloadFile('f', sink)).resolves.toBe(true)
    expect(bytes()).toEqual(Uint8Array.from([1, 2]))
  })

  it('refuses a body that ignored the requested range', async () => {
    const whole = Uint8Array.from([1, 2, 3, 4, 5])
    const { client } = makeClient([
      { json: { files: [{ id: 'id-1', name: 'f' }] } },
      { json: { size: '5' } },
      { arrayBuffer: whole.slice(0, 2).buffer },
      { arrayBuffer: whole.buffer },
    ], 2)
    await expect(client.downloadFile('f', memorySink().sink)).rejects.toMatchObject({ code: ErrorCode.UNKNOWN })
  })

  it('marks the first written chunk so the sink can distinguish create from append', async () => {
    const { client } = makeClient([
      { json: { files: [{ id: 'id-1', name: 'big.db' }] } },
      { json: { size: '6' } },
      { arrayBuffer: Uint8Array.from([1, 2, 3]).buffer },
      { arrayBuffer: Uint8Array.from([4, 5, 6]).buffer },
      { json: { size: '6' } },
    ], 3)

    const calls: boolean[] = []
    const sink: DriveChunkSink = {
      write: (_bytes, isFirstChunk) => {
        calls.push(isFirstChunk)
        return Promise.resolve()
      },
    }

    await client.downloadFile('big.db', sink)

    expect(calls).toEqual([true, false])
  })
})
