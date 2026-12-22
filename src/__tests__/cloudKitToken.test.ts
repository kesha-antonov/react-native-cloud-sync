import { configureCloudKit, __resetConfig } from '../config'
import { type CloudSyncError, ErrorCode } from '../errors'
import { CloudKitRestClient, type CloudKitRestConfig } from '../internal/cloudKitRest'
import { createCloudKitProvider } from '../providers/cloudKit'
import { createCloudStore } from '../store'

interface Reply {
  status?: number
  json?: unknown
  text?: string
  headers?: Record<string, string>
  fail?: boolean
  delayMs?: number
}

const TOKEN_HEADER = 'X-Apple-CloudKit-Web-Auth-Token'

/** What a lookup of records that do not exist answers. */
function absent(body: Record<string, unknown>): unknown[] {
  return ((body.records ?? []) as { recordName: string }[])
    .map(({ recordName }) => ({ recordName, serverErrorCode: 'NOT_FOUND' }))
}

const wait = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))

function sentToken(url: string): string | null {
  return new URL(url).searchParams.get('ckWebAuthToken')
}

function setup(
  reply: (call: number, body: Record<string, unknown>) => Reply,
  config: Partial<CloudKitRestConfig> = {}
) {
  const calls: { token: string | null; path: string; body: Record<string, unknown>; signal?: AbortSignal | null }[] = []
  const state = { active: 0, peak: 0 }
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as Record<string, unknown>
    calls.push({ token: sentToken(url), path: new URL(url).pathname, body, signal: init.signal })
    const r = reply(calls.length - 1, body)
    state.active += 1
    state.peak = Math.max(state.peak, state.active)
    await wait(r.delayMs ?? 1)
    state.active -= 1
    if (r.fail) throw new TypeError('Network request failed')
    const status = r.status ?? 200
    return {
      ok: status < 300,
      status,
      headers: new Headers(r.headers),
      text: () => Promise.resolve(r.text ?? JSON.stringify(r.json ?? { records: absent(body) })),
    } as unknown as Response
  }) as unknown as typeof fetch

  const full: CloudKitRestConfig = {
    containerIdentifier: 'iCloud.test',
    apiToken: 'api',
    environment: 'development',
    getAuthToken: () => 't0',
    fetchImpl,
    ...config,
  }
  return { client: new CloudKitRestClient(full), config: full, calls, state }
}

const rotating = (n: number): Reply => ({ headers: { [TOKEN_HEADER]: `t${n + 1}` } })

describe('web auth token rotation', () => {
  it('sends the token the previous response returned, even if the app still supplies the first', async () => {
    const { client, calls } = setup(rotating)
    await client.getRecord('a')
    await client.getRecord('b')
    await client.getRecord('c')
    expect(calls.map(c => c.token)).toEqual(['t0', 't1', 't2'])
  })

  it('hands every new token to the app', async () => {
    const saved: string[] = []
    const { client } = setup(rotating, { onAuthTokenChanged: t => void saved.push(t) })
    await client.getRecord('a')
    await client.getRecord('b')
    expect(saved).toEqual(['t1', 't2'])
  })

  it('never has two requests share a token', async () => {
    const { client, calls, state } = setup(rotating)
    await Promise.all(['a', 'b', 'c', 'd'].map(k => client.getRecord(k)))
    expect(calls.map(c => c.token)).toEqual(['t0', 't1', 't2', 't3'])
    expect(state.peak).toBe(1)
  })

  it('reads the older session header too', async () => {
    const { client, calls } = setup(() => ({ headers: { 'X-Apple-CloudKit-Session': 'next' } }))
    await client.getRecord('a')
    await client.getRecord('b')
    expect(calls[1].token).toBe('next')
  })

  it('takes a token from a new sign-in over the one it holds', async () => {
    let stored = 't0'
    const { client, calls } = setup(rotating, { getAuthToken: () => stored })
    await client.getRecord('a')
    stored = 'fresh'
    await client.getRecord('b')
    expect(calls[1].token).toBe('fresh')
  })

  it('does not hand back a token once the user has signed out', async () => {
    let stored: string | null = 't0'
    const saved = jest.fn()
    const { client } = setup(n => ({ ...rotating(n), delayMs: 20 }), {
      getAuthToken: () => stored,
      onAuthTokenChanged: saved,
    })
    const read = client.getRecord('a')
    await wait(5)
    stored = null
    await read

    expect(saved).not.toHaveBeenCalled()
    await expect(client.getRecord('b')).rejects.toMatchObject({ code: ErrorCode.NOT_SIGNED_IN })
  })

  it('takes the token from an error response as well', async () => {
    const { client, calls } = setup(n => n === 0
      ? { ...rotating(n), status: 429, json: { serverErrorCode: 'THROTTLED' } }
      : rotating(n))
    await expect(client.getRecord('a')).rejects.toMatchObject({ code: ErrorCode.RATE_LIMITED })
    await client.getRecord('a')
    expect(calls[1].token).toBe('t1')
  })
})

describe('a session under strain', () => {
  it('lasts as long as the app runs, even if the app never saves a token', async () => {
    const { client, calls } = setup(rotating)
    for (let i = 0; i < 60; i += 1) await client.getRecord('a')
    expect(calls.at(-1)!.token).toBe('t59')
  })

  it('an answer to the previous session does not end the new one', async () => {
    let stored = 't0'
    const onAuthExpired = jest.fn()
    const { client } = setup(n => (n === 0 ? { status: 421, delayMs: 20 } : {}), {
      getAuthToken: () => stored, onAuthExpired,
    })
    const old = client.getRecord('a')
    await wait(5)
    stored = 'fresh'
    await expect(old).rejects.toMatchObject({ code: ErrorCode.AUTH_EXPIRED })
    expect(onAuthExpired).not.toHaveBeenCalled()
    expect(await client.isReachable()).toBe(true)
  })

  it('keeps the new token when the body never arrives', async () => {
    const tokens: (string | null)[] = []
    const { client } = setup(() => ({}), {
      fetchImpl: ((url: string, init: RequestInit) => {
        tokens.push(sentToken(url))
        const body = JSON.parse(init.body as string) as Record<string, unknown>
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers({ [TOKEN_HEADER]: `t${tokens.length}` }),
          text: () => tokens.length === 1
            ? Promise.reject(new TypeError('connection lost'))
            : Promise.resolve(JSON.stringify({ records: absent(body) })),
        } as unknown as Response)
      }) as unknown as typeof fetch,
    })
    await expect(client.getRecord('a')).rejects.toMatchObject({ code: ErrorCode.NETWORK_UNAVAILABLE })
    await client.getRecord('a')
    expect(tokens).toEqual(['t0', 't1'])
  })

  it('a failing getAuthToken does not turn a finished request into a failure', async () => {
    let asked = 0
    const { client } = setup(rotating, {
      getAuthToken: () => {
        asked += 1
        if (asked === 2) throw new Error('keychain locked')
        return 't0'
      },
    })
    await expect(client.getRecord('a')).resolves.toBeNull()
  })

  it('an error without a record name is not an absent key', async () => {
    const { client } = setup(() => ({ json: { records: [{ serverErrorCode: 'THROTTLED' }] } }))
    await expect(client.getRecords(['a'])).rejects.toMatchObject({ code: ErrorCode.RATE_LIMITED })
  })

  it('keeps tokens out of the error it reports', async () => {
    const { client } = setup(() => ({}), {
      fetchImpl: ((url: string) => Promise.reject(new Error(`failed: ${url}`))) as unknown as typeof fetch,
      getAuthToken: () => 'secret+token',
    })
    const e = await client.getRecord('a').catch((err: unknown) => err as CloudSyncError)
    expect(String((e as CloudSyncError).cause)).toContain('failed')
    expect(String((e as CloudSyncError).cause)).not.toContain(encodeURIComponent('secret+token'))
  })
})

describe('availability', () => {
  afterEach(__resetConfig)

  it('offline is not signed out, so the store queues the write', async () => {
    const { config } = setup(() => ({ fail: true }))
    const map = new Map<string, string>()
    const store = createCloudStore({
      providers: ['cloudKit'],
      outboxStorage: { getString: k => map.get(k), set: (k, v) => void map.set(k, v) },
    })
    store.registerProvider(createCloudKitProvider(config))

    await store.setItem('k', 'v')
    expect(store.pendingWrites()).toMatchObject([{ key: 'k', value: 'v' }])
    await expect(store.getItem('k')).rejects.toMatchObject({ code: ErrorCode.NETWORK_UNAVAILABLE })
  })

  it('notices a sign-in at once', async () => {
    let stored: string | null = null
    const { client, calls } = setup(() => ({}), { getAuthToken: () => stored })
    expect(await client.isReachable()).toBe(false)
    expect(calls).toHaveLength(0)
    stored = 't0'
    expect(await client.isReachable()).toBe(true)
  })

  it('asks once for a burst of callers, and not at all after a successful request', async () => {
    const burst = setup(() => ({}))
    await Promise.all([1, 2, 3].map(() => burst.client.isReachable()))
    expect(burst.calls).toHaveLength(1)

    const warm = setup(() => ({}))
    await warm.client.getRecord('a')
    await warm.client.isReachable()
    expect(warm.calls).toHaveLength(1)
  })

  it('reports noAccount without a token', async () => {
    const { config } = setup(() => ({}), { getAuthToken: () => null })
    configureCloudKit(config)
    expect(await createCloudKitProvider(config).getAccountStatus()).toBe('noAccount')
  })
})

describe('requests', () => {
  it('times out a body that never arrives, and aborts the request', async () => {
    let signal: AbortSignal | null | undefined
    const { client } = setup(() => ({}), {
      timeoutMs: 20,
      fetchImpl: ((_: string, init: RequestInit) => {
        signal = init.signal
        return Promise.resolve({
          ok: true, status: 200, headers: new Headers(), text: () => new Promise(() => undefined),
        })
      }) as unknown as typeof fetch,
    })
    await expect(client.getRecord('a')).rejects.toMatchObject({ code: ErrorCode.TIMEOUT })
    expect(signal?.aborted).toBe(true)
  })

  it('does not report a key absent on a garbled response', async () => {
    const { client } = setup(() => ({ text: '{"records":[{"recordNa' }))
    await expect(client.getRecord('a')).rejects.toMatchObject({ code: ErrorCode.UNKNOWN })
  })

  it.each([
    { json: { serverErrorCode: 'INTERNAL_ERROR' }, status: 500 },
    { text: '<html>', status: 502 },
  ])('treats a server-side failure as retryable: %j', async (reply) => {
    const { client } = setup(() => reply)
    await expect(client.saveRecord('a', 'v')).rejects.toMatchObject({ code: ErrorCode.RATE_LIMITED })
  })

  it('lists a record type that does not exist yet as empty', async () => {
    const { client } = setup(() => ({
      status: 400, json: { serverErrorCode: 'BAD_REQUEST', reason: 'Did not find record type: KVBlob' },
    }))
    expect(await client.queryRecordNames()).toEqual([])
  })

  it('splits a batch by size as well as by count', async () => {
    const { client, calls } = setup(() => ({}))
    const large = 'x'.repeat(900_000)
    await client.saveRecords([['a', large], ['b', large], ['c', large]])
    expect(calls.map(c => (c.body.operations as unknown[]).length)).toEqual([2, 1])
  })

  it('names the records of a batch that failed', async () => {
    const { client } = setup(() => ({
      json: { records: [{ recordName: 'a' }, { recordName: 'b', serverErrorCode: 'THROTTLED' }] },
    }))
    const error = await client.saveRecords([['a', '1'], ['b', '2']]).catch((e: unknown) => e as CloudSyncError)
    expect((error as CloudSyncError).failures?.map(f => f.key)).toEqual(['b'])
  })
})
