import { ErrorCode } from '../errors'
import { writeEach } from '../internal/batches'
import type { Fault } from '../providers/memory'
import { resolveByTimestamp } from '../resolvers'
import type { CloudStoreOptions } from '../types'
import { around, codeOf, device, expired, full, later, offline, whileFailing } from './device'
import { each, failureOf, onOwnClock, wait } from './fakes'

/**
 * A provider that works but does not take a write: its storage is full, or it
 * finds the value too large. What it has of the key must not be read as if the
 * write had never been made.
 */

onOwnClock()

const TURNED_DOWN = [ErrorCode.QUOTA_EXCEEDED, ErrorCode.PAYLOAD_TOO_LARGE, ErrorCode.UNKNOWN]
const MINUTE = 60_000
const newest = resolveByTimestamp('at')

/** Two providers that both have the key already, and in `mirror` are both to get every write. */
function setup(options: Partial<CloudStoreOptions> = {}) {
  const all = device(['a', 'b'], { writeMode: 'mirror', ...options })
  const [a, b] = all.providers
  for (const p of [a, b]) p.seed({ k: 'old', other: 'x' })
  /** What a read gives, and what each provider has. */
  const state = async () => [await all.store.getItem('k'), a.dump().k, b.dump().k]
  return { ...all, a, b, state }
}

describe('a mirrored value that one provider turns down', () => {
  it('is read back, not the older copy that provider has', async () => {
    for (const code of TURNED_DOWN) {
      const { a, store, state, errors } = setup()
      a.setFault('setItem', { code })
      await store.setItem('k', 'new')
      expect([code, ...await state()]).toEqual([code, 'new', undefined, 'new'])
      expect(errors).toMatchObject([{ code, provider: 'a' }])
      expect(a.dump()).toEqual({ other: 'x' })
      a.setFault('setItem', null)
      await store.multiSet([['k', 'newer']])
      expect(await state()).toEqual(['newer', 'newer', 'newer'])
    }
  })

  it('has that copy removed later when it cannot be right now', async () => {
    const { a, store, state } = setup()
    a.setFault('setItem', full)
    a.setFault('removeItem', offline)
    await store.setItem('k', 'new')
    expect(store.pendingWrites()).toMatchObject([{ provider: 'a', key: 'k', value: null }])
    expect(await store.getItem('k')).toBe('new')
    a.setFault('removeItem', null)
    await store.flushOutbox()
    expect(await state()).toEqual(['new', undefined, 'new'])
  })

  it('leaves the copy alone where it is not outdated for good, or the only one', async () => {
    await each<[Partial<CloudStoreOptions>, ErrorCode, boolean]>({
      'a resolver weighs it': [{ resolve: newest }, ErrorCode.QUOTA_EXCEEDED, true],
      'nothing else has the value': [{ writeMode: 'failover' }, ErrorCode.QUOTA_EXCEEDED, false],
      'somebody else wrote it': [{}, ErrorCode.CONFLICT, false],
      'nobody is signed in there': [{}, ErrorCode.AUTH_EXPIRED, true],
    }, async ([options, code, isTaken]) => {
      const { a, store } = setup(options)
      a.setFault('setItem', { code })
      expect(await codeOf(store.setItem('k', '{"at":1}'))).toBe(isTaken ? 'done' : code)
      expect(a.dump().k).toBe('old')
    })
    const { a, b, store, state } = setup()
    for (const p of [a, b]) p.setFault('setItem', full)
    expect(await codeOf(store.setItem('k', 'new'))).toBe(full.code)
    expect(await state()).toEqual(['old', 'old', 'old'])
  })

  it('is given up on in a flush, and the copy goes once the value is stored elsewhere', async () => {
    for (const missedBy of ['both', 'one']) {
      const { a, b, store, state } = setup()
      await whileFailing(missedBy === 'both' ? [a, b] : [a], () => store.setItem('k', 'new'))
      a.setFault('setItem', full)
      const { dropped, remaining } = await later(MINUTE, () => store.flushOutbox())
      expect(dropped).toMatchObject([{ reason: 'notRetryable', entry: { provider: 'a', value: 'new' }, error: full }])
      expect([missedBy, remaining, ...await state()]).toEqual([missedBy, 0, 'new', undefined, 'new'])
    }
  })

  it('waits in the queue while the other provider is still to get it', async () => {
    for (const refused of ['at once', 'in a flush']) {
      const { a, b, store, state } = setup()
      b.setFault('setItem', offline)
      await whileFailing([a], () => store.setItem('k', 'new'), refused === 'at once' ? full : offline)
      a.setFault('setItem', full)
      expect(await store.flushOutbox()).toMatchObject({ dropped: [], remaining: 2 })
      expect(await state()).toEqual(['new', 'old', 'old'])
      b.setFault('setItem', null)
      expect(await later(MINUTE, () => store.flushOutbox())).toMatchObject({ drained: 1, remaining: 1 })
      expect(await store.getItem('k')).toBe('new')
      expect(await later(10 * MINUTE, () => store.flushOutbox())).toMatchObject({ remaining: 0 })
      expect(await state()).toEqual(['new', undefined, 'new'])
    }
  })

  it('is read back in failover too, when it waits at another provider as well', async () => {
    const { a, b, store, state } = setup({ writeMode: 'failover' })
    await whileFailing([a, b], async () => {
      a.setAvailable(false)
      await store.setItem('k', 'at the second one')
      a.setAvailable(true)
      await store.setItem('k', 'new')
    })
    a.setFault('setItem', full)
    await later(MINUTE, () => store.flushOutbox())
    expect(await state()).toEqual(['new', undefined, 'new'])
  })

  it('keeps the older copy when no other provider has got the value', async () => {
    const { a, b, store, state } = setup()
    await whileFailing([a], () => store.setItem('k', 'new'))
    b.seed({ k: 'of another device' })
    a.setFault('setItem', full)
    expect((await store.flushOutbox()).dropped).toHaveLength(1)
    expect(await state()).toEqual(['old', 'old', 'of another device'])
  })
})

it('a save rejects when reads go on giving what there was before, and nobody will change that', async () => {
  const large = 'larger than four'
  await each<{ options: Partial<CloudStoreOptions>; fault: Fault; value?: string; becomes: string }>({
    'the first provider missed it': { options: { outbox: false }, fault: offline, becomes: offline.code },
    'and is asked again later': { options: {}, fault: offline, becomes: 'done' },
    'a resolver sees both': { options: { outbox: false, resolve: newest }, fault: offline, becomes: 'done' },
    'the older copy cannot be removed there': {
      options: { writeMode: 'failover' }, fault: { code: ErrorCode.UNKNOWN }, value: large, becomes: ErrorCode.UNKNOWN,
    },
    'nor in mirror': { options: {}, fault: { code: ErrorCode.UNKNOWN }, value: large, becomes: ErrorCode.UNKNOWN },
  }, async ({ options, fault, value = '{"at":1}', becomes }) => {
    const { providers: [kv, drive], store } = device(['icloudKV', 'googleDrive'], {
      writeMode: 'mirror', tiering: { kvMaxBytes: large.length - 1, recordMaxBytes: 100 }, ...options,
    })
    kv.seed({ k: '{"at":0}' })
    await whileFailing([kv], async () => {
      expect(await codeOf(store.setItem('k', value))).toBe(becomes)
      expect(await codeOf(store.multiSet([['k', value]]))).toBe(becomes)
    }, fault)
    expect(drive.dump()).toEqual({ k: value })
    expect(await store.getItem('k')).toBe(becomes === 'done' ? value : '{"at":0}')

    // One that reads come to only after it is not in the way.
    drive.setFault('setItem', offline)
    expect(await codeOf(store.setItem('l', '{}'))).toBe('done')
  })
})

it('a batch that fails for some of its keys names them, and is done for the others', async () => {
  const { UNKNOWN } = ErrorCode
  await each<Partial<CloudStoreOptions>>({ failover: { writeMode: 'failover' }, mirror: {} }, async (options) => {
    for (const hasBatches of [true, false]) {
      const { a, b, store } = setup({ ...options, providers: ['a'] })
      a.multiSet = hasBatches
        ? entries => writeEach(entries, ([key]) => key, ([key, value]) => b.setItem(key, value), 'a')
        : undefined
      a.setItem = b.setItem
      a.multiRemove = hasBatches ? keys => writeEach(keys, key => key, key => b.removeItem(key), 'a') : undefined
      a.removeItem = b.removeItem
      a.getAllKeys = b.getAllKeys
      for (const op of ['setItem', 'removeItem'] as const)
        b.setFault(op, { code: UNKNOWN, only: key => key.startsWith('bad') })
      const failed = async (call: Promise<unknown>) =>
        (await failureOf(call)).failures?.map(({ key, error }) => [key, error.code])
      const bad = [['bad1', UNKNOWN], ['bad2', UNKNOWN]]

      b.seed({})
      expect(await failed(store.multiSet([['bad1', '1'], ['k', '2'], ['bad2', '3']]))).toEqual(bad)
      expect(b.dump()).toEqual({ k: '2' })
      b.seed({ k: '1', l: '2', bad1: '3', bad2: '4' })
      expect(await failed(store.multiRemove(['l', 'bad1', 'bad2']))).toEqual(bad)
      expect(await failed(store.clear())).toEqual(bad)
      expect(b.dump()).toEqual({ bad1: '3', bad2: '4' })
      // With nothing done at all, and for one reason, it is the call that has failed.
      expect(await failed(store.clear())).toBeUndefined()
    }
  })
})

describe('a queued value that is given up on', () => {
  it('is so everywhere at the moment the app is told, and not before', async () => {
    await each<[Partial<CloudStoreOptions>, string[]]>({
      failover: [{ writeMode: 'failover' }, ['a k', 'a z', 'b m']],
      mirror: [{}, ['a k', 'a z', 'b k', 'b m', 'b z']],
    }, async ([options, given]) => {
      const { a, b, store, dropped } = setup(options)
      b.seed({ m: 'old' })
      await whileFailing([a, b], async () => {
        await store.setItem('k', 'new')
        await store.removeItem('z')
        await store.setItem('z', 'new')
        a.setAvailable(false)
        await store.setItem('m', 'new')
        a.setAvailable(true)
      })
      const seen: unknown[] = []
      const look = async (): Promise<void> => {
        seen.push([...(await store.multiGet(['k', 'z', 'm'])).map(([, value]) => value), dropped.length])
      }
      // Before that a provider is asked whether it has the value, or removes the key.
      for (const p of [a, b]) {
        p.setFault('setItem', full)
        around(p, 'removeItem', { before: look, after: look })
        const ask = p.multiGet!.bind(p)
        let isLooking = false
        p.multiGet = async (keys) => {
          if (!isLooking) {
            isLooking = true
            await look()
            isLooking = false
          }
          return await ask(keys)
        }
      }
      await later(MINUTE, () => store.flushOutbox())
      expect(seen.length).toBeGreaterThan(3)
      expect(new Set(seen.map(String))).toEqual(new Set(['new,new,new,0']))
      expect(dropped.map(({ entry }) => `${entry.provider} ${entry.key}`).sort()).toEqual(given)
      expect(dropped.every(({ entry, reason }) => entry.value === 'new' && reason === 'notRetryable')).toBe(true)
      expect(await store.multiGet(['k', 'z', 'm'])).toEqual([['k', 'old'], ['z', null], ['m', 'old']])
    })
  })

  it('does not bring back a key that was removed before it was saved', async () => {
    await each<Partial<CloudStoreOptions>>({
      'failover': { writeMode: 'failover' }, 'mirror': {}, 'a resolver': { resolve: candidates => candidates[0].value },
    }, async (options) => {
      const { a, b, store, stored } = setup(options)
      for (const p of [a, b]) for (const op of ['setItem', 'removeItem'] as const) p.setFault(op, offline)
      await store.removeItem('k')
      await store.setItem('k', 'new')
      for (const p of [a, b]) {
        p.setFault('setItem', full)
        p.setFault('removeItem', null)
      }
      await later(MINUTE, () => store.flushOutbox())
      expect(await store.getItem('k')).toBeNull()
      await later(2 * MINUTE, () => store.flushOutbox())
      expect([...stored(), store.pendingWrites()]).toEqual([{ other: 'x' }, { other: 'x' }, []])
    })
  })

  it('leaves its older copy to be removed after a sign-in, when the session has ended meanwhile', async () => {
    const { a, store, state } = setup()
    await whileFailing([a], () => store.setItem('k', 'new'))
    a.setFault('setItem', full)
    a.setFault('removeItem', expired)
    expect(await store.flushOutbox()).toMatchObject({ dropped: [{ entry: { value: 'new' } }], remaining: 1 })
    expect(await state()).toEqual(['new', 'old', 'new'])
    a.setFault('removeItem', null)
    await store.flushOutbox()
    expect([...await state(), store.pendingWrites()]).toEqual(['new', undefined, 'new', []])
  })

  it('is reported once when the app discards it at that very moment', async () => {
    const { a, store, state, dropped } = setup()
    await whileFailing([a], () => store.setItem('k', 'new'))
    a.setFault('setItem', full)
    around(a, 'removeItem', { before: () => store.discardPendingWrites() })
    await store.flushOutbox()
    expect(dropped.map(d => d.reason)).toEqual(['discarded'])
    expect(await state()).toEqual(['new', undefined, 'new'])
  })
})

describe('a removal that one provider refuses', () => {
  it('rejects when that provider goes on showing the key', async () => {
    for (const writeMode of ['failover', 'mirror'] as const)
      for (const code of [...TURNED_DOWN, ErrorCode.CONFLICT, ErrorCode.CANCELLED]) {
        const { a, store, state } = setup({ writeMode })
        a.setFault('removeItem', { code })
        expect(await codeOf(store.removeItem('k'))).toBe(code)
        expect(await state()).toEqual(['old', 'old', undefined])
        expect(await codeOf(store.clear())).toBe(code)
      }
    // Nobody would try again without the outbox.
    const { a, store } = setup({ outbox: false })
    a.setFault('removeItem', offline)
    expect(await codeOf(store.removeItem('k'))).toBe(offline.code)
  })

  it('resolves where no such key can be, or it is removed later', async () => {
    for (const code of [ErrorCode.CONTAINER_MISCONFIGURED, ErrorCode.INVALID_KEY, offline.code]) {
      const { a, store, errors } = setup()
      a.setFault('removeItem', { code })
      await store.removeItem('k')
      expect(errors).toMatchObject([{ code }])
      expect(store.pendingWrites()).toHaveLength(code === offline.code ? 1 : 0)
    }
  })
})

it('read repair leaves a full provider alone for five minutes, or until it takes a write', async () => {
  const value = '{"at":1}'
  const start = async () => {
    const { a, b, store } = setup({ resolve: newest })
    b.seed({ k: value })
    const saves = jest.spyOn(a, 'setItem')
    /** Reads the key, and says how often `a` has been sent anything by then. */
    const read = async () => {
      expect(await store.getItem('k')).toBe(value)
      await wait(1)
      return saves.mock.calls.length
    }
    a.setFault('setItem', full)
    expect([await read(), await read(), await read()]).toEqual([1, 1, 1])
    a.setFault('setItem', null)
    return { a, store, read }
  }

  const waited = await start()
  expect(await later(5 * MINUTE - 1000, waited.read)).toBe(1)
  expect(await later(5 * MINUTE + 1000, waited.read)).toBe(2)
  expect(waited.a.dump().k).toBe(value)

  const written = await start()
  expect(await written.read()).toBe(1)
  await written.store.setItem('other', '{"at":2}')
  expect(await written.read()).toBe(3)
  expect(written.a.dump().k).toBe(value)
})
