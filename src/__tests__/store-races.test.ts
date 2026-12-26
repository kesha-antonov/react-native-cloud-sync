import { CloudSyncError, ErrorCode } from '../errors'
import type { CloudStore } from '../store'
import { around, codeOf, device, expired, full, hold, later, offline, whileFailing } from './device'
import { each, onOwnClock, wait } from './fakes'

/** Calls that overlap. What was asked for last is what stays. */

onOwnClock()

const big = (c: string): string => c.repeat(50)
const tiering = { kvMaxBytes: 10, recordMaxBytes: 1_000_000 }
const failure = (code: ErrorCode): CloudSyncError => new CloudSyncError(code, 'no')

describe('of two writes to one key the later one stays', () => {
  it('though the first takes longer to encode', async () => {
    type Pair = [first: (store: CloudStore) => Promise<unknown>, second: (store: CloudStore) => Promise<unknown>]
    const slow = (store: CloudStore) => store.setItem('k', 'slow')
    await each<Pair>({
      'two saves': [slow, store => store.setItem('k', 'v')],
      'a save and a batch': [slow, store => store.multiSet([['k', 'v'], ['l', 'v']])],
      'a batch and a save': [store => store.multiSet([['k', 'slow'], ['l', 'slow']]), store => store.setItem('k', 'v')],
      'a save and a removal': [slow, store => store.removeItem('k')],
      'a save and a batch of removals': [slow, store => store.multiRemove(['k', 'l'])],
      'a save and clear()': [slow, store => store.clear()],
      'a removal and a save': [store => store.removeItem('k'), store => store.setItem('k', 'v')],
    }, async ([first, second], name) => {
      const { providers: [a], store } = device(['a'], {
        codec: { encode: v => wait(v === 'slow' ? 10 : 0).then(() => v), decode: v => v },
      })
      a.seed({ k: 'old' })
      around(a, 'removeItem', { before: () => wait(5) })
      await Promise.all([first(store), second(store)])
      expect(a.dump().k).toBe(/(removals?|clear\(\))$/.test(name) ? undefined : 'v')
    })
  })

  it('though the first one is only now sent from the queue', async () => {
    for (const isFlushFirst of [true, false]) {
      const { providers: [a], store, stored } = device(['a'])
      await whileFailing([a], () => store.setItem('k', '1'))
      around(a, 'setItem', { before: () => wait(5) })
      around(a, 'multiSet', { before: () => wait(5) })
      const calls = [() => store.flushOutbox(), () => store.setItem('k', '2')]
      const running = (isFlushFirst ? calls : calls.reverse()).map(call => call())
      await Promise.all(running)
      expect([...stored(), store.pendingWrites()]).toEqual([{ k: '2' }, []])
    }
  })

  it('though it goes to another provider than the first one, which is still on its way', async () => {
    const { providers: [a, b], store } = device()
    a.setAvailable(false)
    await whileFailing([b], () => store.setItem('k', '1'))
    a.setAvailable(true)
    const { started, release } = hold(b, 'setItem')
    const flush = store.flushOutbox()
    await started
    await store.setItem('k', '2')
    release()
    await flush
    await store.flushOutbox()
    expect([a.dump(), b.dump()]).toEqual([{ k: '2' }, { k: '2' }])
  })

  it('though it outgrows one provider after the other', async () => {
    const { store, stored } = device(['icloudKV', 'cloudKit', 'b'], { tiering: { ...tiering, recordMaxBytes: 100 } })
    await store.setItem('k', 'small')
    await store.setItem('k', big('1'))
    await store.setItem('k', big('2').repeat(10))
    expect(stored()).toEqual([{}, {}, { k: big('2').repeat(10) }])
  })
})

it('the only stored copy is not removed for a value that is itself only queued', async () => {
  const { providers: [kv, b], store } = device(['icloudKV', 'b'], { tiering })
  kv.seed({ k: 'stored' })
  await whileFailing([kv], () => store.setItem('k', 'small'))
  await whileFailing([b], () => store.setItem('k', big('2')))
  b.setFault('setItem', full)
  await store.flushOutbox()
  expect(await store.getItem('k')).toBe('stored')
})

describe('clear()', () => {
  it('takes with it what is queued, on its way, or being delivered by a flush', async () => {
    const { providers: [a, b], store, stored } = device()
    await whileFailing([a], () => store.multiSet([['queued', '1'], ['sent', '1']]))
    around(a, 'setItem', { before: () => wait(10) })
    around(a, 'multiSet', { before: () => wait(10) })
    around(b, 'getAllKeys', { after: () => wait(20) })
    const running = [store.setItem('running', '1'), store.flushOutbox(), store.clear()]
    await Promise.all(running)
    await store.flushOutbox()
    expect([...stored(), store.pendingWrites()]).toEqual([{}, {}, []])
  })

  it('leaves what is saved after it was called, unless that is refused', async () => {
    for (const writeMode of ['failover', 'mirror'] as const) {
      const { providers: [a, b], store, open, stored } = device(['a', 'b'], { writeMode })
      for (const p of [a, b]) p.seed({ k: '1', l: '1', m: '1', n: '1', o: '1' })
      around(b, 'getAllKeys', { after: () => wait(20) })
      const cleared = store.clear()
      const saves = [store.setItem('k', '2'), store.multiSet([['l', '2'], ['m', '2']])]
      await Promise.all(saves)
      // One is refused, and one waits for the network.
      for (const p of [a, b]) p.setFault('setItem', { ...full, only: key => key === 'n' })
      expect(await codeOf(store.multiSet([['l', '3'], ['n', '3']]))).toBe(ErrorCode.QUOTA_EXCEEDED)
      await whileFailing([a, b], () => store.setItem('m', '3'))
      expect((await cleared).removed.sort()).toEqual(['n', 'o'])
      await store.flushOutbox()
      expect(await open().getAllItems()).toEqual({ k: '2', l: '2', m: '3' })
      // The next one is about these as well.
      await store.clear()
      expect(stored()).toEqual([{}, {}])
    }
  })

  it('takes the older copies wherever nothing newer gets to in the end', async () => {
    type Device = ReturnType<typeof device>
    type Step = (d: Device) => Promise<unknown>
    const saveOffline = (value: string, at = 0): Step => ({ store, providers }) =>
      whileFailing([providers[at]], () => store.setItem('k', value))
    const giveUp: Step = ({ store, providers: [a] }) => {
      a.setFault('setItem', full)
      return later(1000, () => store.flushOutbox())
    }
    const giveUpSlowly: Step = async ({ store, providers: [a, b] }) => {
      a.setFault('setItem', { code: ErrorCode.CONTAINER_MISCONFIGURED })
      around(a, 'setItem', { before: () => wait(10) })
      around(b, 'multiRemove', { before: () => wait(20) })
      void later(1000, () => store.flushOutbox())
      await wait(3)
    }
    const saveElsewhere: Step = async ({ store, providers: [a] }) => {
      a.setAvailable(false)
      await store.setItem('k', 'new')
      a.setAvailable(true)
    }
    const signOut: Step = async ({ store, providers: [, b] }) => {
      await store.getAllItems()
      b.setAvailable(false)
      // Until then it counts as being there.
      await wait(3000)
    }
    const signIn: Step = ({ providers: [, b] }) => Promise.resolve(b.setAvailable(true))
    const copy: Step = ({ store }) => store.migrate({ from: 'a', to: 'b' })
    const saved = { k: 'new' }
    interface Case {
      writeMode?: 'mirror'
      before?: Step
      during: Step[]
      after?: Step
      left?: [a: object, b: object]
    }
    await each<Case>({
      'given up on before': { during: [saveOffline('new'), giveUp] },
      'given up on meanwhile': { during: [saveOffline('new'), giveUpSlowly] },
      'given up on later': { during: [saveOffline('new')], after: giveUp },
      'replaced by one that is given up on': { during: [saveOffline('new'), saveOffline('newer'), giveUp] },
      'sent by now': {
        during: [saveOffline('new'), ({ store }) => later(5000, () => store.flushOutbox())], left: [saved, {}],
      },
      'taken by the other provider': { during: [saveElsewhere], left: [{}, saved] },
      'taken by one of the two': { writeMode: 'mirror', during: [saveElsewhere], left: [{}, saved] },
      'taken by one that was signed out when this was called': {
        writeMode: 'mirror', before: signOut, during: [signIn, saveElsewhere], left: [{}, saved],
      },
      'copied to the other provider': {
        during: [({ store }) => store.setItem('k', 'new'), copy], left: [saved, saved],
      },
      'copied to where it had not got to': {
        writeMode: 'mirror', during: [saveOffline('new', 1), copy], left: [saved, saved],
      },
      // It waits for the other provider only, and gets there with the copy of what is the older value here.
      'the same as before, and copied to where it was to go': {
        during: [
          ({ providers: [a] }) => Promise.resolve(a.setAvailable(false)), saveOffline('old', 1),
          ({ providers: [a] }) => Promise.resolve(a.setAvailable(true)), copy,
        ],
        left: [{}, { k: 'old' }],
      },
    }, async ({ writeMode, before, during, after, left = [{}, {}] }) => {
      const all = device(['a', 'b'], { writeMode })
      const { store, stored, providers: [a, b] } = all
      for (const p of [a, b]) p.seed({ k: 'old', l: 'old' })
      await before?.(all)
      const listing = hold(before == null ? b : a, 'getAllKeys')
      const cleared = store.clear()
      await listing.started
      for (const step of during) await step(all)
      listing.release()
      await cleared
      await after?.(all)
      await later(5000, () => store.flushOutbox())
      expect([...stored(), store.pendingWrites()]).toEqual([...left, []])
    })
  })

  it('leaves it also with those that get it only after their next sign-in', async () => {
    for (const isNamed of [true, false]) {
      const { providers, store, stored } = device(['a', 'b', 'c'], { writeMode: 'mirror' })
      const [a, b, c] = providers
      let isKnown = true
      for (const p of providers) {
        p.seed({ k: 'old', l: 'old' })
        p.getAccountId = () => (isKnown ? Promise.resolve('alice') : Promise.reject(failure(offline.code)))
        delete p.onAccountChange
      }
      await whileFailing([b], () => store.setItem('k', 'earlier'))
      const listing = hold(a, 'getAllKeys')
      const cleared = codeOf(store.clear())
      await listing.started
      b.setAvailable(false)
      // The others may not be able to say now whose all this is.
      isKnown = isNamed
      await whileFailing([c], async () => {
        await store.setItem('k', 'new')
        listing.release()
        expect(await cleared).toBe('done')
      }, expired)
      b.setAvailable(true)
      isKnown = true
      await store.flushOutbox()
      // One had nothing of it queued, and has missed it. The old value goes all the same.
      expect(stored()).toEqual([{ k: 'new' }, { k: 'new' }, {}])
    }
  })
})

describe('migrate()', () => {
  it('does not put an older copy on top of what is saved while it runs, or in front of it', async () => {
    for (const continueOnError of [true, false]) {
      const { providers: [kv, cloud, drive, backup], store }
        = device(['icloudKV', 'cloudKit', 'drive', 'backup'], { tiering, providers: ['icloudKV', 'cloudKit', 'drive'] })
      const old = { first: 'old', small: 'old', large: 'old', gone: 'old' }
      drive.seed(old)
      around(drive, 'getAllKeys', { after: () => Promise.all([
        store.setItem('small', 'new'), store.setItem('large', big('n')), store.removeItem('gone'),
      ]) })
      const { copied, skipped, failed } = await store.migrate({ from: 'drive', to: 'icloudKV', continueOnError })
      expect([copied, skipped, failed]).toEqual([['first'], ['small', 'large', 'gone'], []])
      expect([kv.dump(), cloud.dump()]).toEqual([{ first: 'old', small: 'new' }, { large: big('n') }])

      // Where this store does not read, an older copy is better than none.
      drive.seed(old)
      await store.migrate({ from: 'drive', to: 'backup', continueOnError })
      expect(backup.dump()).toEqual({ first: 'old', small: 'old', large: 'old' })
    }
  })

  it('copies what is saved at the source while it runs, unless it was saved elsewhere after that', async () => {
    for (const writeMode of ['failover', 'mirror'] as const)
      for (const isOutdated of [false, true]) {
        const { providers: [a, b], store } = device(['a', 'b'], { writeMode })
        a.seed({ k: 'old', l: 'old' })
        around(a, 'getAllKeys', { after: async () => {
          await store.setItem('k', 'new')
          if (!isOutdated) return
          a.setAvailable(false)
          await store.setItem('k', 'newer')
          a.setAvailable(true)
        } })
        expect((await store.migrate({ from: 'a', to: 'b' })).copied).toEqual(isOutdated ? ['l'] : ['k', 'l'])
        expect(b.dump()).toEqual({ k: isOutdated ? 'newer' : 'new', l: 'old' })
      }
  })
})

describe('a write that never ends', () => {
  it('holds up its own key only', async () => {
    const { providers: [a], store } = device(['a'], {
      codec: { encode: v => (v === 'stuck' ? new Promise<string>(() => undefined) : v), decode: v => v },
    })
    a.setFault('setItem', offline)
    await store.multiSet([['x', '1'], ['y', '2']])
    a.setFault('setItem', null)
    void store.setItem('x', 'stuck')
    const flush = store.flushOutbox()
    await wait(9_000)
    expect(a.dump()).toEqual({})
    await wait(2_000)
    expect(await flush).toMatchObject({ drained: 1, remaining: 1 })
    expect(a.dump()).toEqual({ y: '2' })
    expect(store.pendingWrites()).toMatchObject([{ key: 'x', value: '1', lastErrorCode: offline.code }])
  })
})
