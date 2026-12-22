import { __resetConfig, configureGoogleDrive } from '../config'
import { ErrorCode, type CloudSyncError } from '../errors'
import { GoogleDriveClient, type GoogleDriveConfig } from '../internal/googleDriveRest'
import { createGoogleDriveProvider, googleDrive } from '../providers/googleDrive'
import type { RemoteChangeEvent } from '../types'

const rn = (globalThis as unknown as { __RNCloudSync: { setAppState: (s: string) => void } }).__RNCloudSync

const wait = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))

interface StoredFile { id: string; name: string; value: string; version: string; modifiedTime: string }

/**
 * Enough of Drive to hold files, list them and report changes. Behaves like the
 * real one where it matters here: names are not unique.
 */
function fakeDrive(seed: [string, string][] = []) {
  const files = new Map<string, StoredFile>()
  const changes: { fileId: string; removed?: boolean; file?: StoredFile }[] = []
  const calls: string[] = []
  const state = { active: 0, peak: 0, user: 'alice', respond: null as null | ((call: string) => Response | null) }
  let clock = 0

  const store = (id: string, name: string, value: string): StoredFile => {
    clock += 1
    const file = { id, name, value, version: String(clock), modifiedTime: new Date(clock * 1000).toISOString() }
    files.set(id, file)
    changes.push({ fileId: id, file })
    return file
  }
  const create = (name: string, value: string): StoredFile => store(`id-${clock + 1}`, name, value)
  const remove = (id: string): void => {
    files.delete(id)
    changes.push({ fileId: id, removed: true })
  }
  for (const [name, value] of seed) create(name, value)

  const reply = (body: unknown, status = 200, headers = {}): Response => ({
    ok: status < 300,
    status,
    headers: new Headers(headers),
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
  } as unknown as Response)

  function handle(url: URL, init: RequestInit): Response {
    const method = init.method ?? 'GET'
    const id = decodeURIComponent(/\/files\/([^/?]+)/.exec(url.pathname)?.[1] ?? '')

    if (url.pathname.endsWith('/about'))
      return reply({ user: { permissionId: state.user } })
    if (url.pathname.endsWith('/startPageToken')) return reply({ startPageToken: String(changes.length) })
    if (url.pathname.endsWith('/changes')) {
      const from = Number(url.searchParams.get('pageToken'))
      return reply({ changes: changes.slice(from), newStartPageToken: String(changes.length) })
    }
    if (method === 'POST') {
      const parts = (init.body as string).split('\r\n\r\n')
      const { name } = JSON.parse(parts[1].split('\r\n')[0]) as { name: string }
      return reply(create(name, parts[2].split('\r\n')[0]))
    }
    if (id === '') {
      const names = [...(url.searchParams.get('q') ?? '').matchAll(/name='([^']*)'/g)].map(m => m[1])
      return reply({ files: [...files.values()].filter(f => names.length === 0 || names.includes(f.name)) })
    }
    const file = files.get(id)
    if (file == null) return reply({}, 404)
    if (method === 'DELETE') {
      remove(id)
      return reply('', 204)
    }
    if (method === 'PATCH') return reply(store(id, file.name, init.body as string))
    return reply(file.value)
  }

  const fetchImpl = (async (raw: string, init: RequestInit) => {
    const url = new URL(raw)
    const call = `${init.method ?? 'GET'} ${url.pathname.split('/').pop()!}`
    calls.push(call)
    state.active += 1
    state.peak = Math.max(state.peak, state.active)
    await wait(2)
    state.active -= 1
    return state.respond?.(call) ?? handle(url, init)
  }) as unknown as typeof fetch

  return { files, calls, state, create, store, remove, reply, fetchImpl }
}

type Drive = ReturnType<typeof fakeDrive>

function clientFor(drive: Drive, config: Partial<GoogleDriveConfig> = {}): GoogleDriveClient {
  return new GoogleDriveClient({ getAccessToken: () => 'token', fetchImpl: drive.fetchImpl, ...config })
}

const valuesOf = (drive: Drive): string[] => [...drive.files.values()].map(f => f.value)

describe('one name, one file', () => {
  it('two first writes at once make one file holding the later value', async () => {
    const drive = fakeDrive()
    const client = clientFor(drive)
    await Promise.all([client.setItem('k', 'first'), client.setItem('k', 'second')])
    expect(valuesOf(drive)).toEqual(['second'])
  })

  it('removeItem deletes every copy, so an older one cannot come back', async () => {
    const drive = fakeDrive([['k', 'older'], ['k', 'newer']])
    const client = clientFor(drive)
    expect(await client.getItem('k')).toBe('newer')
    await client.removeItem('k')
    expect(await client.getItem('k')).toBeNull()
  })

  it('a write follows a file that was replaced elsewhere instead of adding a second', async () => {
    const drive = fakeDrive([['k', 'old']])
    const client = clientFor(drive)
    await client.getItem('k')
    drive.remove([...drive.files.keys()][0])
    drive.create('k', 'theirs')

    await client.setItem('k', 'mine')
    expect(valuesOf(drive)).toEqual(['mine'])
  })
})

it('getItemWithMeta never lends an old value the time of a newer write', async () => {
  const drive = fakeDrive([['k', 'old']])
  const client = clientFor(drive)
  const listedAt = Date.parse([...drive.files.values()][0].modifiedTime)
  const writes: Promise<void>[] = []
  const id = [...drive.files.keys()][0]
  drive.state.respond = (call) => {
    if (call !== `GET ${id}` || writes.length > 0) return null
    // The download answers with the old content while a write goes through.
    writes.push(client.setItem('k', 'new'))
    return drive.reply('old')
  }
  const read = await client.getItemWithMeta('k')
  await Promise.all(writes)
  expect(read).toMatchObject({ value: 'old', modifiedAt: listedAt })
})

describe('many keys', () => {
  const seed = Array.from({ length: 30 }, (_, i) => [`k${i}`, `v${i}`] as [string, string])
  const keys = seed.map(([k]) => k)
  const listings = (drive: Drive): number => drive.calls.filter(c => c === 'GET files').length

  it('reads with one listing and several downloads at a time', async () => {
    const drive = fakeDrive(seed)
    expect(await clientFor(drive).getItems([...keys, 'absent', 'k0'])).toEqual([...seed.map(([, v]) => v), null, 'v0'])
    expect(listings(drive)).toBe(1)
    expect(drive.calls).toHaveLength(31)
    expect(drive.state.peak).toBeGreaterThan(1)
    expect(drive.state.peak).toBeLessThanOrEqual(6)
  })

  it('writes with one listing', async () => {
    const drive = fakeDrive(seed)
    await clientFor(drive).setItems(keys.map(k => [k, 'new']))
    expect(listings(drive)).toBe(1)
    expect(new Set(valuesOf(drive))).toEqual(new Set(['new']))
  })

  it('creates new keys without looking each one up again', async () => {
    const drive = fakeDrive()
    await clientFor(drive).setItems(seed)
    expect(listings(drive)).toBe(1)
    expect(drive.files.size).toBe(30)
  })

  it('removes with one listing', async () => {
    const drive = fakeDrive(seed)
    await clientFor(drive).removeItems(keys)
    expect(listings(drive)).toBe(1)
    expect(drive.files.size).toBe(0)
  })

  it('names the keys that failed and writes the rest', async () => {
    const drive = fakeDrive([['a', '1'], ['b', '1']])
    const [, b] = [...drive.files.keys()]
    drive.state.respond = call => call === `PATCH ${b}` ? drive.reply({}, 400) : null

    const error = await clientFor(drive).setItems([['a', '2'], ['b', '2']])
      .catch((e: unknown) => e as CloudSyncError)
    expect((error as CloudSyncError).failures?.map(f => f.key)).toEqual(['b'])
    expect(valuesOf(drive)).toEqual(['2', '1'])
  })
})

describe('responses', () => {
  it('times out a body that never arrives', async () => {
    const client = new GoogleDriveClient({
      getAccessToken: () => 'token',
      timeoutMs: 20,
      fetchImpl: (() => Promise.resolve({
        ok: true, status: 200, headers: new Headers(), json: () => new Promise(() => undefined),
      })) as unknown as typeof fetch,
    })
    await expect(client.getItem('k')).rejects.toMatchObject({ code: ErrorCode.TIMEOUT })
  })

  it('honours Retry-After on a 403 rate limit', async () => {
    const drive = fakeDrive()
    drive.state.respond = () => drive.reply(
      { error: { errors: [{ reason: 'userRateLimitExceeded' }] } }, 403, { 'Retry-After': '7' }
    )
    await expect(clientFor(drive).getItem('k')).rejects.toMatchObject({
      code: ErrorCode.RATE_LIMITED, retryAfterMs: 7000,
    })
  })

  it('an empty token is not a sign-in', async () => {
    expect(await clientFor(fakeDrive(), { getAccessToken: () => '' }).hasToken()).toBe(false)
  })

  it('looks the account up once per token', async () => {
    const drive = fakeDrive()
    let token = 'one'
    const client = clientFor(drive, { getAccessToken: () => token })
    expect(await Promise.all([client.getAccountId(), client.getAccountId()])).toEqual(['alice', 'alice'])
    expect(drive.calls).toHaveLength(1)

    token = 'two'
    drive.state.user = 'bob'
    expect(await client.getAccountId()).toBe('bob')
  })
})

describe('change polling', () => {
  afterEach(() => {
    __resetConfig()
    rn.setAppState('active')
  })

  function watch(drive: Drive) {
    const provider = createGoogleDriveProvider({
      getAccessToken: () => 'token', fetchImpl: drive.fetchImpl, changePollIntervalMs: 15,
    })
    const events: RemoteChangeEvent[] = []
    const stop = provider.onRemoteChange!(e => events.push(e))
    return { provider, stop, keys: () => events.flatMap(e => e.keys) }
  }

  it('reports what another device wrote, and not what this one did', async () => {
    const drive = fakeDrive([['theirs', '1'], ['mine', '1']])
    const { provider, stop, keys } = watch(drive)
    await wait(10)
    await provider.setItem('mine', '2')
    await provider.setItem('gone', '1')
    await provider.removeItem('gone')
    drive.create('new-elsewhere', '1')
    await wait(60)
    stop()
    expect(new Set(keys())).toEqual(new Set(['new-elsewhere']))
  })

  it('reports a file deleted for good elsewhere, which arrives without its name', async () => {
    const drive = fakeDrive([['k', '1']])
    const { provider, stop, keys } = watch(drive)
    await provider.getItem('k')
    await wait(10)
    drive.remove([...drive.files.keys()][0])
    await wait(60)
    stop()
    expect(keys()).toEqual(['k'])
  })

  it('reports a same-named file another device created, though its version is the same', async () => {
    const drive = fakeDrive()
    const client = clientFor(drive)
    const cursor = await client.getStartPageToken()
    await client.setItem('k', 'mine')
    const mine = [...drive.files.values()][0]
    const theirs = drive.create('k', 'theirs')
    theirs.version = mine.version

    expect((await client.pollChanges(cursor)).names).toEqual(['k'])
    expect(await client.getItem('k')).toBe('theirs')
  })

  it('does not lose a deletion when a later page of changes fails', async () => {
    const drive = fakeDrive([['k', '1']])
    const client = clientFor(drive)
    await client.getItem('k')
    const id = [...drive.files.keys()][0]
    let page = 0
    drive.state.respond = (call) => {
      if (call !== 'GET changes') return null
      page += 1
      if (page === 1) return drive.reply({ changes: [{ fileId: id, removed: true }], nextPageToken: '2' })
      if (page === 2) return drive.reply({}, 503)
      return drive.reply({ changes: [{ fileId: id, removed: true }], newStartPageToken: '3' })
    }
    await expect(client.pollChanges('1')).rejects.toMatchObject({ code: ErrorCode.RATE_LIMITED })
    expect(await client.pollChanges('1')).toEqual({ names: ['k'], nextToken: '3' })
  })

  it('takes a new cursor at once when caches are cleared during a poll', async () => {
    const drive = fakeDrive()
    const provider = createGoogleDriveProvider({
      getAccessToken: () => 'token', fetchImpl: drive.fetchImpl, changePollIntervalMs: 60_000,
    })
    const stop = provider.onRemoteChange!(() => undefined)
    provider.clearCaches!()
    await wait(30)
    stop()
    expect(drive.calls.filter(c => c === 'GET startPageToken')).toHaveLength(2)
  })

  it('makes no requests in the background', async () => {
    const drive = fakeDrive()
    const { stop } = watch(drive)
    await wait(30)
    rn.setAppState('background')
    await wait(10)
    const before = drive.calls.length
    await wait(60)
    stop()
    expect(drive.calls.length).toBe(before)
  })

  it('a listener added before configuration starts working after it', async () => {
    jest.useFakeTimers()
    try {
      const drive = fakeDrive()
      const events: RemoteChangeEvent[] = []
      const stop = googleDrive.onRemoteChange!(e => events.push(e))
      configureGoogleDrive({ getAccessToken: () => 'token', fetchImpl: drive.fetchImpl })
      await jest.advanceTimersByTimeAsync(31_000)
      drive.create('k', '1')
      await jest.advanceTimersByTimeAsync(31_000)
      stop()
      expect(events.map(e => e.keys)).toEqual([['k']])
    }
    finally {
      jest.useRealTimers()
    }
  })
})
