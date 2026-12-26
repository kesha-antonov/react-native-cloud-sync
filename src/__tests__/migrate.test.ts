import { ErrorCode } from '../errors'
import { around, device, full, later, offline, whileFailing } from './device'
import { failureOf } from './fakes'

/** Copying everything from one provider to another. */

const values = (n: number): Record<string, string> =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, `v${i}`]))

/** What `migrate()` has done, in short. */
const outcome = ({ copied, skipped, failed }: Awaited<ReturnType<ReturnType<typeof device>['store']['migrate']>>) =>
  ({ copied, skipped, failed: failed.map(f => [f.key, f.error.code, f.error.provider]) })

it('copies in batches, leaves the source as it is, and tells how far it is', async () => {
  const { providers: [a, b], store, stored } = device()
  a.seed(values(120))
  b.seed({ k0: 'older', own: 'x' })
  const progress: number[][] = []
  const result = await store.migrate({ from: 'a', to: 'b', onProgress: (...at) => progress.push(at) })
  expect(outcome(result)).toEqual({ copied: Object.keys(values(120)), skipped: [], failed: [] })
  expect(stored()).toEqual([values(120), { ...values(120), own: 'x' }])
  expect([a.calls.getItem, b.calls.setItem]).toEqual([3, 3])
  expect(progress).toHaveLength(120)
  expect(progress[119]).toEqual([120, 120])
})

it('copies key by key where one of the two has no batches, and only what it is told to', async () => {
  for (const without of ['multiGet', 'multiSet'] as const) {
    const { providers: [a, b], store } = device()
    a.seed(values(10))
    delete a[without]
    delete b[without]
    const result = await store.migrate({ from: 'a', to: 'b', filter: key => key !== 'k3' })
    expect(result.copied).toHaveLength(9)
    expect(Object.keys(b.dump())).toHaveLength(9)
    expect(b.dump().k3).toBeUndefined()
  }
})

it('goes on after a failure and names the key and the provider, or stops there', async () => {
  const { providers: [a, b], store, errors } = device()
  a.seed({ k: '1', bad: '2', gone: '3', worse: '4', l: '5' })
  a.setFault('getItem', { ...offline, only: key => key === 'worse' })
  b.setFault('setItem', { ...full, only: key => key === 'bad' })
  // Removed by another device since it was listed.
  around(a, 'getAllKeys', { after: () => a.seed({ k: '1', bad: '2', worse: '4', l: '5' }) })
  const failed = [['bad', ErrorCode.QUOTA_EXCEEDED, 'b'], ['worse', ErrorCode.NETWORK_UNAVAILABLE, 'a']]
  expect(outcome(await store.migrate({ from: 'a', to: 'b' })))
    .toEqual({ copied: ['k', 'l'], skipped: ['gone'], failed })
  expect(b.dump()).toEqual({ k: '1', l: '5' })
  expect(errors.map(e => [e.code, e.provider])).toEqual(failed.map(([, ...rest]) => rest))

  b.seed({})
  a.seed({ k: '1', bad: '2', l: '5' })
  expect(outcome(await store.migrate({ from: 'a', to: 'b', continueOnError: false })))
    .toEqual({ copied: ['k'], skipped: [], failed: failed.slice(0, 1) })
  expect(b.dump()).toEqual({ k: '1' })
})

it('stops for another user, whose data does not go to the one before or the other way round', async () => {
  for (const continueOnError of [true, false]) {
    const { providers: [a, b], store } = device()
    a.seed({ k: 'of alice', l: 'of alice' })
    around(a, 'getItem', { after: () => a.emitAccountChange({ status: 'available', identityChanged: true }) })
    around(a, 'multiGet', { after: () => a.emitAccountChange({ status: 'available', identityChanged: true }) })
    const { copied, failed } = await store.migrate({ from: 'a', to: 'b', continueOnError })
    expect([copied, b.dump()]).toEqual([[], {}])
    expect(failed.map(f => f.error.code)).toEqual(Array(continueOnError ? 2 : 1).fill(ErrorCode.CANCELLED))
  }
})

it('has no part in what somebody has who signs in only while it runs', async () => {
  for (const [i, provider] of ['a', 'b'].entries()) {
    const { providers, store } = device()
    providers[0].seed({ k: 'v' })
    providers[i].setAvailable(false)
    const failure = failureOf(store.migrate({ from: 'a', to: 'b' }))
    providers[i].setAvailable(true)
    expect(await failure).toMatchObject({ code: ErrorCode.NOT_SIGNED_IN, provider })
    expect(providers[1].dump()).toEqual({})
  }
})

describe('with writes still queued', () => {
  it('a removal for the destination does not take the copy with it, unless that has failed', async () => {
    for (const isBatched of [true, false])
      for (const fails of [false, true]) {
        const { providers: [a, b], store, stored } = device()
        if (!isBatched) delete b.multiSet
        b.seed({ k: 'older', l: 'older' })
        await whileFailing([b], () => store.multiRemove(['k', 'l']))
        await store.setItem('k', 'v')
        if (fails) b.setFault('setItem', full)
        const { copied } = await store.migrate({ from: 'a', to: 'b' })
        expect(copied).toEqual(fails ? [] : ['k'])
        // What the user removed and has not saved since goes all the same.
        expect(store.pendingWrites().map(e => e.key)).toEqual(fails ? ['k', 'l'] : ['l'])
        await store.flushOutbox()
        expect(stored()).toEqual([{ k: 'v' }, fails ? {} : { k: 'v' }])
        expect(a.dump()).toEqual({ k: 'v' })
      }
  })

  it('a value for the destination is what it gets, and not reported as copied unless it is the same', async () => {
    for (const isBatched of [true, false]) {
      const { providers: [a, b], store, stored } = device(['a', 'b'], { writeMode: 'mirror' })
      if (!isBatched) delete a.multiGet
      await whileFailing([b], () => store.multiSet([['k', 'saved'], ['same', 'v']]))
      // From another device.
      a.seed({ ...a.dump(), k: 'of another device' })
      expect(outcome(await store.migrate({ from: 'a', to: 'b' })))
        .toEqual({ copied: ['same'], skipped: ['k'], failed: [] })
      expect(b.dump()).toEqual({ same: 'v' })
      await store.flushOutbox()
      expect(stored()).toEqual([{ k: 'of another device', same: 'v' }, { k: 'saved', same: 'v' }])
    }
  })

  it('the same value counts as sent, and does not take the copy with it when the provider is full later', async () => {
    const { providers: [a, b], store, stored } = device(['a', 'b'], { writeMode: 'mirror' })
    b.seed({ k: 'old' })
    await whileFailing([b], () => store.removeItem('k').then(() => store.setItem('k', 'v')))
    expect(outcome(await store.migrate({ from: 'a', to: 'b' }))).toEqual({ copied: ['k'], skipped: [], failed: [] })
    b.setFault('setItem', full)
    await later(1000, () => store.flushOutbox())
    expect([...stored(), store.pendingWrites()]).toEqual([{ k: 'v' }, { k: 'v' }, []])
    expect(a.dump()).toEqual({ k: 'v' })

    // Until it was sent, it hid an older copy where it is too large.
    const saved = { k: 'a large value' }
    for (const isSomebodyElses of [false, true]) {
      const tiered = device(['icloudKV', 'cloudKit', 'drive'], { tiering: { kvMaxBytes: 5, recordMaxBytes: 50 } })
      const [small, large, drive] = tiered.providers
      delete small.onAccountChange
      small.setAccountId('alice')
      small.seed({ k: 'old' })
      drive.seed(saved)
      await whileFailing([large], () => tiered.store.setItem('k', saved.k))
      if (isSomebodyElses) small.setAccountId('bob')
      await tiered.store.migrate({ from: 'drive', to: 'cloudKit' })
      expect([...tiered.stored(), tiered.store.pendingWrites()])
        .toEqual([isSomebodyElses ? { k: 'old' } : {}, saved, saved, []])
    }
  })

  it('unless it is that of another user, who is not there any more', async () => {
    const { providers: [a, b], store, dropped } = device(['a', 'b'], { writeMode: 'mirror' })
    delete b.onAccountChange
    b.setAccountId('alice')
    await whileFailing([b], () => store.setItem('k', 'of alice'))
    b.setAccountId('bob')
    a.seed({ k: 'v' })
    expect(outcome(await store.migrate({ from: 'a', to: 'b' }))).toEqual({ copied: ['k'], skipped: [], failed: [] })
    await store.flushOutbox()
    expect(b.dump()).toEqual({ k: 'v' })
    expect(dropped).toMatchObject([{ entry: { value: 'of alice' }, reason: 'accountChanged' }])
  })

  it('a copy that a larger value is to replace is not taken for the value', async () => {
    const { providers: [small, large, other], store, stored } = device(['icloudKV', 'cloudKit', 'other'], {
      tiering: { kvMaxBytes: 5, recordMaxBytes: 50 },
    })
    small.seed({ k: 'old', l: 'v' })
    await whileFailing([large], () => store.setItem('k', 'a large value'))
    expect(outcome(await store.migrate({ from: 'icloudKV', to: 'other' })))
      .toEqual({ copied: ['l'], skipped: ['k'], failed: [] })
    await store.flushOutbox()
    expect(stored()).toEqual([{ l: 'v' }, { k: 'a large value' }, { l: 'v' }])
    expect(other.dump()).toEqual({ l: 'v' })
  })
})
