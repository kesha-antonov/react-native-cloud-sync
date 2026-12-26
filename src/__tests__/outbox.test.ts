import { batchError, CloudSyncError, ErrorCode } from '../errors'
import { writeEach } from '../internal/batches'
import type { MemoryProvider } from '../providers/memory'
import { resolveByPreferenceOrder } from '../resolvers'
import type { CloudStore } from '../store'
import type { CloudStoreOptions, OutboxEntry } from '../types'
import { codeOf, device, expired, full, hold, later, offline, whileFailing } from './device'
import { each, onOwnClock, wait } from './fakes'

/** Writes that could not be made: what waits in the queue, when it is sent, and when it is given up on. */

onOwnClock()

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
/** The provider wants a sign-in first. */
const TURNED_AWAY = [ErrorCode.AUTH_EXPIRED, ErrorCode.NOT_SIGNED_IN, ErrorCode.ACCOUNT_RESTRICTED]
const { AUTH_EXPIRED, INVALID_KEY, NETWORK_UNAVAILABLE, PAYLOAD_TOO_LARGE, QUOTA_EXCEEDED, TIMEOUT } = ErrorCode

describe('a write that fails', () => {
  it('is queued when it can work later, and sent by the next flush', async () => {
    const codes = [
      NETWORK_UNAVAILABLE, TIMEOUT, ErrorCode.RATE_LIMITED,
      ErrorCode.ACCOUNT_UNAVAILABLE, ErrorCode.ACCOUNT_UNDETERMINED,
    ]
    for (const code of codes) {
      const { providers: [a], store, stored, errors } = device(['a'])
      a.seed({ gone: 'x', also: 'y' })
      const before = Date.now()
      await whileFailing([a], async () => {
        await store.setItem('k', 'v')
        await store.multiSet([['l', '1'], ['m', '2']])
        await store.removeItem('gone')
        await store.multiRemove(['also'])
      }, { code })
      expect(errors).toMatchObject(Array.from({ length: 4 }, () => ({ code, provider: 'a' })))
      const entries = store.pendingWrites()
      const { enqueuedAt } = entries[0]
      expect(enqueuedAt).toBeGreaterThanOrEqual(before)
      expect(entries[0]).toEqual({
        key: 'k', value: 'v', provider: 'a', attempts: 0, enqueuedAt, nextAttemptAt: enqueuedAt, lastErrorCode: code,
      })
      expect(entries.map(e => [e.key, e.value]))
        .toEqual([['k', 'v'], ['l', '1'], ['m', '2'], ['gone', null], ['also', null]])
      // The app gets a copy of the queue.
      entries[0].value = 'changed'
      expect(await store.flushOutbox()).toEqual({ drained: 5, remaining: 0, dropped: [] })
      expect(stored()).toEqual([{ k: 'v', l: '1', m: '2' }])
      expect(await store.flushOutbox()).toEqual({ drained: 0, remaining: 0, dropped: [] })
    }
  })

  it('is not when it cannot, or without an outbox', async () => {
    const codes = [
      QUOTA_EXCEEDED, PAYLOAD_TOO_LARGE, INVALID_KEY, AUTH_EXPIRED, ErrorCode.CONFLICT, ErrorCode.CANCELLED,
      ErrorCode.CONTAINER_MISCONFIGURED, ErrorCode.UNKNOWN, NETWORK_UNAVAILABLE,
    ]
    for (const code of codes) {
      const { providers: [a], store, stored } = device(['a'], { outbox: code !== NETWORK_UNAVAILABLE })
      a.seed({ k: 'old' })
      await whileFailing([a], async () => {
        expect(await codeOf(store.setItem('k', 'v'))).toBe(code)
        expect(await codeOf(store.multiSet([['k', 'v'], ['l', 'v']]))).toBe(code)
        expect(await codeOf(store.removeItem('k'))).toBe(code)
      }, { code })
      expect([store.pendingWrites(), ...stored()]).toEqual([[], { k: 'old' }])
    }
  })

  it('in mirror is one that no provider has taken', async () => {
    const { providers: [a, b], store, stored } = device(['a', 'b'], { writeMode: 'mirror' })
    await whileFailing([b], () => store.setItem('k', '1'))
    await whileFailing([b], () => store.setItem('l', '1'), expired)
    expect(store.pendingWrites()).toMatchObject([{ provider: 'b', key: 'k' }])
    await store.flushOutbox()
    expect(stored()).toEqual([{ k: '1', l: '1' }, { k: '1' }])
    a.setFault('setItem', full)
    b.setFault('setItem', full)
    expect(await codeOf(store.setItem('k', '2'))).toBe(QUOTA_EXCEEDED)
  })

  it('of a batch only the keys that failed are queued', async () => {
    const { providers: [a], store } = device(['a'])
    const failing = (code: ErrorCode) => () =>
      Promise.reject(batchError([{ key: 'bad', error: new CloudSyncError(code, 'no') }]))
    a.multiSet = failing(ErrorCode.RATE_LIMITED)
    a.multiRemove = failing(NETWORK_UNAVAILABLE)
    await store.multiSet([['good', '1'], ['bad', '2']])
    expect(store.pendingWrites()).toMatchObject([{ key: 'bad', value: '2', lastErrorCode: 'ERR_RATE_LIMITED' }])
    await store.multiRemove(['good', 'bad'])
    expect(store.pendingWrites()).toMatchObject([{ key: 'bad', value: null, lastErrorCode: NETWORK_UNAVAILABLE }])
  })
})

describe('a newer write takes the place of a queued one', () => {
  it('whichever way it is made', async () => {
    const { providers: [a], store, stored } = device(['a'])
    const queue = (value: string) => whileFailing([a], () => store.multiSet([['k', value], ['l', value]]))
    await queue('1')
    await store.setItem('k', '2')
    await store.multiSet([['l', '2']])
    expect([store.pendingWrites(), ...stored()]).toEqual([[], { k: '2', l: '2' }])
    await queue('3')
    await store.removeItem('k')
    await store.multiRemove(['l'])
    await store.flushOutbox()
    expect([store.pendingWrites(), ...stored()]).toEqual([[], {}])
  })

  it('also when it goes to another provider, the first one being signed out', async () => {
    const { providers: [a], store, stored } = device()
    await whileFailing([a], () => store.multiSet([['k', '1'], ['gone', '1']]))
    a.setAvailable(false)
    await store.setItem('k', '2')
    await store.removeItem('gone')
    a.setAvailable(true)
    expect(store.pendingWrites()).toMatchObject([{ key: 'k', value: '2' }, { key: 'gone', value: null }])
    await store.flushOutbox()
    expect(stored()).toEqual([{ k: '2' }, { k: '2' }])
  })

  it('also when the queued one is on its way just then', async () => {
    const { providers: [a], store } = device(['a'])
    a.setFault('setItem', offline)
    await store.multiSet([['k', '1'], ['other', '1']])
    const { started, release } = hold(a, 'multiSet')
    const flush = store.flushOutbox()
    await started
    const save = store.setItem('k', '2')
    // And the user gives up on the other one.
    expect(store.discardPendingWrites(e => e.key === 'other')).toBe(1)
    release()
    await Promise.all([flush, save])
    expect(store.pendingWrites()).toMatchObject([{ key: 'k', value: '2' }])
  })
})

describe('a flush', () => {
  it('sends the queue in one batch, and writes it to the disk once, also when that fails', async () => {
    const { providers: [a], store, outboxStorage } = device(['a'])
    a.setFault('setItem', offline)
    for (let i = 0; i < 40; i += 1) await store.setItem(`k${i}`, 'v')
    const writes = jest.spyOn(outboxStorage, 'set')
    for (const fault of [offline, null]) {
      a.setFault('setItem', fault)
      const requests = a.calls.setItem
      writes.mockClear()
      const result = await later(fault ? 0 : 60_000, () => store.flushOutbox())
      expect(result).toMatchObject(fault ? { drained: 0, remaining: 40 } : { drained: 40, remaining: 0 })
      expect([a.calls.setItem - requests, writes.mock.calls.length]).toEqual([1, 1])
    }
  })

  it('goes key by key where a provider has no batches', async () => {
    const { providers: [a], store, stored } = device(['a'])
    store.registerProvider({ ...a, multiSet: undefined, multiRemove: undefined })
    a.seed({ x: '1', y: '1' })
    await whileFailing([a], async () => {
      await store.multiSet(['k', 'l', 'm', 'n', 'o'].map(key => [key, 'v']))
      await store.multiRemove(['x', 'y'])
    })
    expect(await store.flushOutbox()).toMatchObject({ drained: 7, remaining: 0 })
    expect(stored()).toEqual([{ k: 'v', l: 'v', m: 'v', n: 'v', o: 'v' }])
  })

  it('gets on where every key takes a request, also if the app is never open for long', async () => {
    for (const hasBatches of [true, false]) {
      const { providers: [a], open, store, written } = device(['a'])
      const entries = Array.from({ length: 100 }, (_, i): [string, string] => [`k${i}`, 'v'])
      await whileFailing([a], () => store.multiSet(entries))
      const left: number[] = []
      while (left.length < 2) {
        let isOpen = true
        const setItem = async (key: string, value: string): Promise<void> => {
          await wait(1000)
          await (isOpen ? a.setItem(key, value) : new Promise(() => undefined))
        }
        const multiSet = (some: [string, string][]) => writeEach(some, ([key]) => key, entry => setItem(...entry), 'a')
        const next = open()
        next.registerProvider({ ...a, setItem, multiSet: hasBatches ? multiSet : undefined, requestPerKey: hasBatches })
        void next.flushOutbox()
        await wait(20_000)
        isOpen = false
        left.push((JSON.parse(written()) as unknown[]).length)
      }
      expect(left).toEqual([52, 0])
    }
  })

  it('is not made twice at a time, and leaves what is queued meanwhile', async () => {
    const { providers: [a, b], store } = device(['a', 'b'], { writeMode: 'mirror' })
    await whileFailing([b], () => store.setItem('k', 'v'))
    const { started, release } = hold(b, 'setItem')
    const requests = b.calls.setItem
    const flushes = [store.flushOutbox(), store.flushOutbox()]
    await started
    const save = whileFailing([a], () => store.setItem('later', 'v'))
    release()
    const [one, other] = await Promise.all(flushes)
    await save
    expect(one).toBe(other)
    expect(b.dump()).toEqual({ k: 'v', later: 'v' })
    expect(b.calls.setItem - requests).toBe(2)
    expect(store.pendingWrites()).toMatchObject([{ provider: 'a', key: 'later' }])
  })

  it('stops at a provider after the first failure that would meet all the rest too', async () => {
    const { RATE_LIMITED } = ErrorCode
    // A batch that was not taken as a whole is tried key by key, unless there is nobody to take it, or not yet.
    for (const [code, retryAfterMs, sent] of [
      [NETWORK_UNAVAILABLE, undefined, 1], [AUTH_EXPIRED, undefined, 1],
      [RATE_LIMITED, undefined, 2], [RATE_LIMITED, 90_000, 1],
    ] as const) {
      const { providers: [a, b], store, stored } = device(['a', 'b'], { writeMode: 'mirror' })
      const keys = Array.from({ length: 250 }, (_, i) => `k${i}`)
      await whileFailing([a, b], () => store.multiSet(keys.map(key => [key, 'v'])))
      a.setFault('setItem', { code, retryAfterMs })
      const requests = a.calls.setItem
      const now = Date.now()
      expect(await store.flushOutbox()).toMatchObject({ drained: 250, remaining: 250, dropped: [] })
      expect(a.calls.setItem - requests).toBe(sent)
      expect(stored().map(items => Object.keys(items).length)).toEqual([0, 250])
      // The whole batch waits as long as the server has asked for.
      if (retryAfterMs != null)
        expect(store.pendingWrites().filter(e => e.nextAttemptAt >= now + retryAfterMs)).toHaveLength(100)
    }
  })

  it('does not hold back a batch for one bad record in it', async () => {
    const { providers: [a], store, stored, dropped } = device(['a'])
    await whileFailing([a], () => store.multiSet([['x', 'v'], ['bad', 'v'], ['y', 'v']]))
    a.setFault('setItem', { code: INVALID_KEY, only: key => key === 'bad' })
    expect(await store.flushOutbox()).toMatchObject({ drained: 2, remaining: 0 })
    expect(stored()).toEqual([{ x: 'v', y: 'v' }])
    expect(dropped).toMatchObject([{ reason: 'notRetryable', entry: { key: 'bad' } }])
  })
})

describe('a queued write that fails again', () => {
  /** With `k` in the queue, and the provider failing with the code from now on. */
  async function queued(code: ErrorCode, options = {}, retryAfterMs?: number) {
    const all = device(['a'], options)
    const [a] = all.providers
    await whileFailing([a], () => all.store.setItem('k', 'v'))
    a.setFault('setItem', { code, retryAfterMs })
    return { ...all, a }
  }

  it('is tried again later and later, or when the server says', async () => {
    const { store } = await queued(TIMEOUT)
    const now = Date.now()
    const clock = jest.spyOn(Date, 'now')
    const waits: number[] = []
    let time = now
    // However often. It is what the user has written, and what stands in its way will pass.
    for (let i = 0; i < 30; i += 1) {
      clock.mockReturnValue(time)
      expect(await store.flushOutbox()).toMatchObject({ drained: 0, remaining: 1, dropped: [] })
      const [entry] = store.pendingWrites()
      expect([entry.attempts, entry.lastErrorCode]).toEqual([i + 1, TIMEOUT])
      waits.push((entry.nextAttemptAt - time) / 1000)
      time = entry.nextAttemptAt
    }
    expect(waits).toEqual([2, 4, 8, 16, 32, 64, 128, 256, ...Array<number>(22).fill(300)])
    clock.mockRestore()

    for (const [hint, wanted] of [[90_000, 90_000], [365 * DAY, 60 * MINUTE], [-5, 0]])
      for (const isFirst of [true, false]) {
        const told = await queued(ErrorCode.RATE_LIMITED, {}, hint)
        const before = Date.now()
        await (isFirst ? told.store.setItem('k', 'v') : told.store.flushOutbox())
        const waitsFor = told.store.pendingWrites()[0].nextAttemptAt - before
        expect(waitsFor).toBeGreaterThanOrEqual(wanted)
        expect(waitsFor).toBeLessThan(wanted + 1000)
      }
  })

  it('is not sent before its time, or given up on before that where the app has set a limit', async () => {
    const { a, store, dropped } = await queued(TIMEOUT, { outboxMaxAttempts: 2 })
    await store.flushOutbox()
    const requests = a.calls.setItem
    expect(await store.flushOutbox()).toMatchObject({ drained: 0, remaining: 1 })
    expect(a.calls.setItem).toBe(requests)
    await later(2100, () => store.flushOutbox())
    expect(dropped)
      .toMatchObject([{ reason: 'tooManyAttempts', entry: { key: 'k', attempts: 2 }, error: { code: TIMEOUT } }])
  })

  it('waits for the network or a sign-in without using up attempts', async () => {
    for (const code of [NETWORK_UNAVAILABLE, ...TURNED_AWAY]) {
      const { a, store, stored, dropped } = await queued(code, { outboxMaxAttempts: 2 })
      a.seed({ gone: 'x' })
      a.setFault('removeItem', offline)
      await store.removeItem('gone')
      a.setFault('removeItem', { code })
      for (let i = 0; i < 15; i += 1)
        expect(await later(i * MINUTE, () => store.flushOutbox())).toEqual({ drained: 0, remaining: 2, dropped: [] })
      // The values go first. When they are turned away, the removals are not even sent.
      expect(store.pendingWrites()).toMatchObject([
        { key: 'k', attempts: 0, lastErrorCode: code }, { key: 'gone', attempts: 0, lastErrorCode: offline.code },
      ])
      a.setFault('setItem', null)
      a.setFault('removeItem', null)
      expect(await later(20 * MINUTE, () => store.flushOutbox())).toMatchObject({ drained: 2, remaining: 0 })
      expect([...stored(), dropped]).toEqual([{ k: 'v' }, []])
    }
  })

  it('is given up on for what no waiting changes, and says so', async () => {
    for (const code of [QUOTA_EXCEEDED, PAYLOAD_TOO_LARGE, INVALID_KEY, ErrorCode.UNKNOWN]) {
      const { store, dropped, errors } = await queued(code)
      const given = { reason: 'notRetryable', entry: { key: 'k', value: 'v', provider: 'a' }, error: { code } }
      expect(await store.flushOutbox()).toMatchObject({ drained: 0, remaining: 0, dropped: [given] })
      expect(dropped).toMatchObject([given])
      expect(errors.map(e => e.code)).toEqual([NETWORK_UNAVAILABLE, code])
    }
  })

  it('is given up on after a week, or the time the app sets', async () => {
    for (const [options, limit] of [[{}, 7 * DAY], [{ outboxMaxAgeMs: MINUTE }, MINUTE]] as const) {
      const { store, dropped } = await queued(AUTH_EXPIRED, options)
      await later(limit - 1000, () => store.flushOutbox())
      expect(dropped).toEqual([])
      expect(await later(limit + 1000, () => store.flushOutbox()))
        .toMatchObject({ remaining: 0, dropped: [{ reason: 'expired', entry: { key: 'k' } }] })
    }
  })

  it('or when the queue is full, the oldest first, or the app wants none of it', async () => {
    const { store, dropped } = await queued(NETWORK_UNAVAILABLE, { outboxMaxEntries: 3 })
    await store.multiSet([['l', '1'], ['m', '1'], ['n', '1']])
    expect(dropped).toMatchObject([{ reason: 'queueFull', entry: { key: 'k' } }])
    expect(store.discardPendingWrites(e => e.key === 'm')).toBe(1)
    expect(store.pendingWrites().map(e => e.key)).toEqual(['l', 'n'])
    expect(store.discardPendingWrites()).toBe(2)
    expect(store.discardPendingWrites()).toBe(0)
    expect(dropped.map(d => [d.entry.key, d.reason]).slice(1))
      .toEqual([['m', 'discarded'], ['l', 'discarded'], ['n', 'discarded']])
  })
})

describe('the storage of the queue', () => {
  const entry = (over: Partial<Record<keyof OutboxEntry, unknown>> = {}) => {
    const now = Date.now()
    return { key: 'k', value: 'v', provider: 'a', attempts: 0, nextAttemptAt: now, enqueuedAt: now - 1000, ...over }
  }
  const OUTBOX = 'rncs.outbox.v1'

  /** The app is started with this in its storage. */
  function found(queue: unknown, names = ['a'], options = {}) {
    const all = device(names, options)
    all.outboxStorage.set(OUTBOX, typeof queue === 'string' ? queue : JSON.stringify(queue))
    const written = (): OutboxEntry[] => JSON.parse(all.written()) as OutboxEntry[]
    return { ...all, store: all.open(), written }
  }

  it('is cleaned of entries that make no sense, for good', async () => {
    const broken = [
      entry({ key: '' }), entry({ key: 5 }), entry({ provider: '' }), entry({ value: 1 }), entry({ value: undefined }),
      entry({ attempts: -3 }), entry({ attempts: null }), entry({ nextAttemptAt: null }), entry({ enqueuedAt: '1' }),
      entry({ accountId: 7 }), null, 'x', [],
    ]
    const queue = JSON.stringify([...broken, entry({ key: 'good' })]).replace('"attempts":null', '"attempts":1e999')
    const { store, stored, written } = found(queue)
    expect(store.pendingWrites().map(e => e.key)).toEqual(['good'])
    expect(written().map(e => e.key)).toEqual(['good'])
    expect(await store.flushOutbox()).toMatchObject({ drained: 1, remaining: 0 })
    expect(stored()).toEqual([{ good: 'v' }])
    for (const unreadable of ['{', '{"key":"k"}', 'null']) expect(found(unreadable).store.pendingWrites()).toEqual([])
  })

  it('never gets what is to be encrypted, and is rid of what an earlier version left', async () => {
    const { providers: [secret, plain], store, stored, written }
      = found([entry({ provider: 'cloudKitEncrypted', value: 'OLD-SECRET' })], ['cloudKitEncrypted', 'memory'], {
        writeMode: 'mirror',
      })
    expect(written()).toEqual([])
    await whileFailing([secret, plain], () => store.setItem('pin', '1234'))
    expect(written()).toMatchObject([{ provider: 'memory', key: 'pin', value: '1234' }])
    expect(store.pendingWrites()).toHaveLength(3)
    await store.flushOutbox()
    expect(stored()).toEqual([{ k: 'OLD-SECRET', pin: '1234' }, { pin: '1234' }])
  })

  it('can have been written with a wrong clock', async () => {
    const ahead = Date.now() + 300 * DAY
    const wrong = found([entry({ nextAttemptAt: ahead, enqueuedAt: ahead })])
    expect(await wrong.store.flushOutbox()).toMatchObject({ drained: 1, remaining: 0 })
    const right = found([entry({ nextAttemptAt: Date.now() + 30 * MINUTE })])
    expect(await right.store.flushOutbox()).toMatchObject({ drained: 0, remaining: 1 })

    // Set back while the app runs.
    const { providers: [a], store } = device(['a'])
    await later(90 * DAY, () => whileFailing([a], () => store.setItem('k', 'v')))
    expect(await store.flushOutbox()).toMatchObject({ drained: 1, remaining: 0 })
  })

  it('does not give this user\'s run a removal another one made with a wrong clock', async () => {
    const ahead = Date.now() + 300 * DAY
    const { providers: [a], outboxStorage, open, stored, dropped }
      = found([entry({ value: null, nextAttemptAt: ahead, enqueuedAt: ahead })])
    outboxStorage.set('rncs.accounts.v1', JSON.stringify({ a: 'alice' }))
    outboxStorage.set(OUTBOX, JSON.stringify([entry({ value: null, nextAttemptAt: ahead, enqueuedAt: ahead })]))
    a.seed({ k: 'of bob' })
    a.setAccountId('bob')
    const store = open()
    expect(await store.getItem('k')).toBe('of bob')
    await store.flushOutbox()
    expect([...stored(), dropped.map(d => d.reason)]).toEqual([{ k: 'of bob' }, ['accountChanged']])
  })

  it('can fail, and the store goes on in memory', async () => {
    const { providers: [a], store, open, outboxStorage, stored, errors, written, dropped }
      = found([entry({ key: 'earlier' })])
    const { getString, set } = outboxStorage
    const broken = (): never => {
      throw new Error('disk full')
    }
    // Not even readable, as when the phone is locked. What is in there is not written over, but added to later.
    outboxStorage.getString = broken
    const locked = open()
    await whileFailing([a], () => locked.setItem('k', 'v'))
    expect(locked.pendingWrites().map(e => e.key)).toEqual(['k'])
    await wait(0)
    expect(errors.map(e => e.message)).toEqual([
      expect.stringContaining('could not be read'), expect.stringContaining('Injected'),
    ])
    outboxStorage.getString = getString
    expect(written().map(e => e.key)).toEqual(['earlier'])
    await locked.getItem('k')
    expect(written().map(e => e.key)).toEqual(['earlier', 'k'])
    locked.dispose()

    // Full. A write that has landed does not fail for it, nor does the older one go out after it.
    await whileFailing([a], () => store.setItem('k', 'older'))
    outboxStorage.set = broken
    await store.setItem('k', 'new')
    expect(await store.flushOutbox()).toMatchObject({ drained: 1, remaining: 0 })
    expect(stored()).toEqual([{ earlier: 'v', k: 'new' }])
    await whileFailing([a], () => store.multiSet([['l', '1'], ['m', '1']]))
    expect(store.pendingWrites()).toHaveLength(2)
    expect(errors.filter(e => e.message.includes('could not be written'))).toHaveLength(1)
    a.emitAccountChange({ status: 'available', identityChanged: true })
    expect(dropped.map(d => d.reason)).toEqual(['accountChanged', 'accountChanged'])
    expect(written()).toHaveLength(2)
    outboxStorage.set = set
    await store.flushOutbox()
    expect(written()).toEqual([])
    expect(stored()).toEqual([{ earlier: 'v', k: 'new' }])
  })

  it('can be locked when the app starts, and what is done until it is not goes on top', async () => {
    interface Run { a: MemoryProvider; b: MemoryProvider; store: CloudStore }
    interface Case {
      options?: Partial<CloudStoreOptions>
      earlier: (run: Run) => Promise<unknown>
      meanwhile: (run: Run) => Promise<unknown>
      stored: Record<string, string>[]
      isLost?: boolean
    }
    const saves = (key: string, value: string) => ({ store }: Run) => store.setItem(key, value)
    const saved = (value: string) => ({ a, store }: Run) => whileFailing([a], () => store.setItem('k', value))
    const removed = ({ a, store }: Run) => whileFailing([a], () => store.removeItem('k'))
    const atB = async ({ b, store }: Run): Promise<void> => {
      await whileFailing([b], () => store.setItem('k', 'older'))
      b.setAvailable(false)
    }
    await each<Case>({
      'a save': { earlier: saved('older'), meanwhile: saves('k', 'new'), stored: [{ k: 'new' }, { k: 'new' }] },
      'a save of what was removed': {
        earlier: removed, meanwhile: saves('k', 'new'), stored: [{ k: 'new' }, { k: 'new' }],
      },
      'a removal': { earlier: saved('older'), meanwhile: r => r.store.removeItem('k'), stored: [{}, {}] },
      'clear()': {
        earlier: r => whileFailing([r.a, r.b], () => r.store.setItem('l', 'only queued')),
        meanwhile: r => r.store.clear(),
        stored: [{}, {}],
      },
      'a save to another key': {
        earlier: saved('older'), meanwhile: saves('l', '1'), stored: [{ k: 'older', l: '1' }, { k: 'older', l: '1' }],
      },
      // The older copy of what is stored elsewhere is of no use to anybody.
      'a save that gets to one of them only': {
        earlier: atB, meanwhile: saves('k', 'new'), stored: [{ k: 'new' }, {}],
      },
      'a removal that gets to one of them only': {
        earlier: r => r.store.getAllKeys().then(() => r.b.setAvailable(false)),
        meanwhile: r => r.store.removeItem('k'),
        stored: [{}, {}],
      },
      // It would copy what the user has removed.
      'a read that repairs': {
        options: { resolve: resolveByPreferenceOrder },
        earlier: removed,
        meanwhile: r => r.store.getItem('k'),
        stored: [{}, {}],
      },
      'a migration': {
        earlier: removed,
        meanwhile: async r => expect(await codeOf(r.store.migrate({ from: 'a', to: 'b' }))).toBe(ErrorCode.UNKNOWN),
        stored: [{}, {}],
      },
      'a save by somebody else': {
        earlier: saved('of alice'),
        meanwhile: (r) => {
          for (const p of [r.a, r.b]) p.reset()
          for (const p of [r.a, r.b]) p.setAccountId('bob')
          return r.store.setItem('l', 'of bob')
        },
        stored: [{ l: 'of bob' }, { l: 'of bob' }],
        isLost: true,
      },
    }, async ({ options, earlier, meanwhile, stored: expected, isLost = false }) => {
      const { providers: [a, b], store: first, outboxStorage, open, stored, dropped }
        = device(['a', 'b'], { writeMode: 'mirror', ...options })
      for (const p of [a, b]) p.seed({ k: 'old' })
      for (const p of [a, b]) p.setAccountId('alice')
      await earlier({ a, b, store: first })
      const { getString } = outboxStorage
      outboxStorage.getString = () => {
        throw new Error('locked')
      }
      const store = open()
      await meanwhile({ a, b, store })
      outboxStorage.getString = getString
      for (const p of [a, b]) p.setAvailable(true)
      await store.flushOutbox()
      expect([stored(), store.pendingWrites(), dropped.map(d => d.reason)])
        .toEqual([expected, [], isLost ? ['accountChanged'] : []])
    })
  })

  it('can still have a queue when the outbox is switched off, and what is written then goes on top', async () => {
    const { providers: [a], store, stored, outboxStorage } = device(['a'])
    await whileFailing([a], () => store.multiSet([['k', 'older'], ['l', 'older'], ['m', 'queued']]))
    const { store: next } = device(['a'], { outbox: false, outboxStorage })
    next.registerProvider(a)
    await next.setItem('k', 'new')
    await next.removeItem('l')
    expect(await next.getItem('m')).toBe('queued')
    await whileFailing([a], async () => expect(await codeOf(next.setItem('n', 'v'))).toBe(NETWORK_UNAVAILABLE))
    expect(await next.flushOutbox()).toEqual({ drained: 1, remaining: 0, dropped: [] })
    expect(stored()).toEqual([{ k: 'new', m: 'queued' }])
  })

  it('can be one that answers with promises, which the app is told does not do', async () => {
    const pending: number[] = []
    const { providers: [a], errors, open } = device(['a'], {
      outboxStorage: { getString: (() => Promise.resolve(null)) as unknown as () => undefined, set: () => undefined },
      onError: (e) => {
        errors.push(e)
        // The store is there by then.
        pending.push(store.pendingWrites().length)
      },
    })
    const store: CloudStore = open()
    await whileFailing([a], () => store.setItem('k', 'v'))
    await wait(0)
    expect(errors.map(e => String((e.cause as Error | undefined)?.message)))
      .toEqual(expect.arrayContaining([expect.stringContaining('not a promise')]))
    expect(pending[0]).toBe(0)
    expect(await store.flushOutbox()).toMatchObject({ drained: 1, remaining: 0 })
    expect(a.dump()).toEqual({ k: 'v' })
  })

  it('can belong to two stores, which leave each other\'s queue alone', async () => {
    interface Pair { store: CloudStore; a: MemoryProvider }
    await each<(pair: Pair) => unknown>({
      'a write to the same key': ({ store }) => store.setItem('k', 'mine'),
      'a removal of it': ({ store }) => store.removeItem('k'),
      'clear()': ({ store }) => store.clear(),
      'a flush': ({ store }) => store.flushOutbox(),
      'discardPendingWrites()': ({ store }) => store.discardPendingWrites(),
      'an account switch': ({ a }) => a.emitAccountChange({ status: 'available', identityChanged: true }),
      'an offline write': ({ store, a }) => whileFailing([a], () => store.setItem('k', 'mine')),
    }, async (act) => {
      for (const isLockedAtFirst of [false, true]) {
        const { providers: [a, b], store, open, dropped, outboxStorage } = device()
        const other = open(['b'])
        const { getString } = outboxStorage
        if (isLockedAtFirst)
          outboxStorage.getString = () => {
            throw new Error('locked')
          }
        const mine = open(['a'])
        outboxStorage.getString = getString
        await wait(1)
        await whileFailing([b], () => other.setItem('k', 'theirs'))
        const queued = other.pendingWrites()
        expect(queued).toMatchObject([{ key: 'k', value: 'theirs', provider: 'b' }])
        expect(mine.pendingWrites()).toEqual([])
        await mine.getItem('k')
        await act({ store: mine, a })
        expect(dropped).toEqual([])
        expect(other.pendingWrites()).toEqual(queued)
        await other.flushOutbox()
        expect([b.dump(), other.pendingWrites()]).toEqual([{ k: 'theirs' }, []])
        store.dispose()
      }
    })
  })

  it('can have writes for a provider that is not there yet, or no longer', async () => {
    const { providers: [a], outboxStorage, open, written, dropped } = found([])
    outboxStorage.set(OUTBOX, JSON.stringify([
      entry({ provider: 'late' }),
      entry({ provider: 'gone', key: 'old', enqueuedAt: Date.now() - 31 * DAY }),
      entry({ provider: 'gone', key: 'recent', enqueuedAt: Date.now() - 10 * DAY }),
    ]))
    const store = open(['a', 'late'])
    await wait(0)
    expect(written().map(e => e.key)).toEqual(['k', 'recent'])
    expect(dropped).toMatchObject([{ reason: 'expired', entry: { key: 'old' } }])
    expect(await store.flushOutbox()).toMatchObject({ drained: 0, remaining: 1, dropped: [] })
    store.registerProvider({ ...a, name: 'late' })
    expect(await store.flushOutbox()).toMatchObject({ drained: 1, remaining: 0 })
    expect(a.dump()).toEqual({ k: 'v' })

    // Nor does it hold up a value for another one, though that is too large for a third.
    const { providers: [kv, drive], open: start, stored, errors } = device(['icloudKV', 'googleDrive'], {
      tiering: { kvMaxBytes: 1, recordMaxBytes: 1 },
    })
    kv.seed({ k: '1' })
    const other = start(['icloudKV', 'googleDrive', 'late'])
    await whileFailing([drive], () => other.setItem('k', 'large'))
    errors.length = 0
    expect(await other.flushOutbox()).toMatchObject({ drained: 1, remaining: 0 })
    expect([stored(), errors]).toEqual([[{}, { k: 'large' }], []])
  })
})
