import { ErrorCode } from '../errors'
import type { CloudStore } from '../store'
import { type CloudStoreOptions, DEFAULT_TIERING } from '../types'
import { around, device, expired, full, hold, offline, readings, whileFailing } from './device'
import { each, onOwnClock, wait } from './fakes'

/**
 * Values that are too large for some of the providers, and values that change
 * provider for this or another reason. No read may give an older copy on the
 * way, or find nothing.
 */

onOwnClock()

const tiering = { kvMaxBytes: 16, recordMaxBytes: 64 }
const [small, large, larger, huge] = ['small', 'l'.repeat(40), 'L'.repeat(50), 'h'.repeat(100)]
const modes = { failover: 'failover', mirror: 'mirror' } as const

describe('a value goes where there is room for it', () => {
  const all = { s: small, l: large, h: huge }

  it('to the first such provider, or in mirror to all of them, alone or in a batch', async () => {
    await each(modes, async (writeMode) => {
      const { store, stored } = device(['icloudKV', 'cloudKit', 'googleDrive'], { writeMode, tiering })
      const saves = [
        async () => {
          for (const [key, value] of Object.entries(all)) await store.setItem(key, value)
        },
        () => store.multiSet(Object.entries(all)),
      ]
      for (const save of saves) {
        await save()
        expect(stored()).toEqual(writeMode === 'mirror'
          ? [{ s: small }, { s: small, l: large }, all]
          : [{ s: small }, { l: large }, { h: huge }])
        expect(await store.getAllItems()).toEqual(all)
        await store.multiRemove(Object.keys(all))
        expect(stored()).toEqual([{}, {}, {}])
      }
    })
  })

  it('and nowhere if there is none, with nothing else of the batch either', async () => {
    await each(modes, async (writeMode) => {
      const { providers: [, cloud], store, stored } = device(['icloudKV', 'cloudKit'], { writeMode, tiering })
      const limitBytes = writeMode === 'mirror' ? 64 : 16
      const error = { code: ErrorCode.PAYLOAD_TOO_LARGE, actualBytes: 100, limitBytes }
      await expect(store.setItem('h', huge)).rejects.toMatchObject(error)
      await expect(store.multiSet([['s', small], ['h', huge]])).rejects.toMatchObject(error)
      cloud.setAvailable(false)
      await expect(store.setItem('l', large)).rejects.toMatchObject({ ...error, actualBytes: 40, limitBytes: 16 })
      expect(stored()).toEqual([{}, {}])
      expect(store.pendingWrites()).toEqual([])
    })
  })

  it('by the size in UTF-8, as the codec leaves it', async () => {
    const codec = { encode: (v: string) => `###${v}`, decode: (v: string) => v.slice(3) }
    const { store, stored } = device(['icloudKV', 'cloudKit'], { tiering, codec })
    await store.multiSet([['fits', 'x'.repeat(13)], ['not', 'x'.repeat(14)], ['nor', 'я'.repeat(7)]])
    expect(stored().map(Object.keys)).toEqual([['fits'], ['not', 'nor']])
    expect(await store.getItem('nor')).toBe('я'.repeat(7))
    await expect(store.setItem('k', 'x'.repeat(62))).rejects.toMatchObject({ actualBytes: 65 })
  })

  it('with limits that suit iCloud, unless there are to be none', async () => {
    const { kvMaxBytes, recordMaxBytes } = DEFAULT_TIERING
    const values = { a: 'x'.repeat(kvMaxBytes), b: 'x'.repeat(kvMaxBytes + 1), c: 'x'.repeat(recordMaxBytes + 1) }
    const names = ['icloudKV', 'cloudKitEncrypted', 'googleDrive']
    const usual = device(names)
    await usual.store.multiSet(Object.entries(values))
    expect(usual.stored().map(Object.keys)).toEqual([['a'], ['b'], ['c']])
    const off = device(names, { tiering: 'off' })
    await off.store.multiSet(Object.entries(values))
    expect(off.stored().map(Object.keys)).toEqual([['a', 'b', 'c'], [], []])
  })
})

/** With a small value in the key-value store, which it is about to outgrow. */
function outgrowing(options: Partial<CloudStoreOptions> = {}) {
  const all = device(['icloudKV', 'cloudKit'], { tiering, ...options })
  const [kv, cloud] = all.providers
  kv.seed({ k: small })
  return { ...all, kv, cloud }
}

describe('a value that outgrows the key-value store', () => {
  it('leaves no older copy there, whichever way it gets to the other provider', async () => {
    const longest: Partial<CloudStoreOptions> = {
      resolve: candidates => candidates.map(c => c.value).sort((a, b) => b.length - a.length)[0],
    }
    type Setup = ReturnType<typeof outgrowing>
    await each<[Partial<CloudStoreOptions>, (setup: Setup) => Promise<unknown>]>({
      'saved': [{}, ({ store }) => store.setItem('k', large)],
      'saved in mirror': [{ writeMode: 'mirror' }, ({ store }) => store.setItem('k', large)],
      'saved in a batch': [{}, ({ store }) => store.multiSet([['k', large], ['other', small]])],
      'saved by another device, and repaired': [longest, async ({ cloud, store }) => {
        cloud.seed({ k: large })
        await store.getItem('k')
        await wait(1)
      }],
    }, async ([options, act]) => {
      const setup = outgrowing(options)
      await act(setup)
      expect(setup.stored().map(items => items.k)).toEqual([undefined, large])
      expect(await readings(setup.store)).toEqual([large, large, large])
    })
  })

  it('has that copy removed later when it cannot be right now', async () => {
    const causes = [offline, expired, { code: ErrorCode.NOT_SIGNED_IN }, { code: ErrorCode.ACCOUNT_RESTRICTED }]
    for (const writeMode of ['failover', 'mirror'] as const)
      for (const cause of causes)
        for (const by of ['a save', 'a flush']) {
          const { kv, cloud, store, stored } = outgrowing({ writeMode })
          if (by === 'a flush') await whileFailing([cloud], () => store.setItem('k', large))
          kv.setFault('removeItem', cause)
          await (by === 'a flush' ? store.flushOutbox() : store.setItem('k', large))
          expect(store.pendingWrites())
            .toMatchObject([{ provider: 'icloudKV', key: 'k', value: null, lastErrorCode: cause.code }])
          expect(await readings(store)).toEqual([large, large, large])
          kv.setFault('removeItem', null)
          await store.flushOutbox()
          expect([by, ...stored(), store.pendingWrites()]).toEqual([by, {}, { k: large }, []])
        }
  })

  it('takes the place of a small one that is still to be sent there', async () => {
    await each(modes, async (writeMode) => {
      const { kv, cloud, store, stored } = outgrowing({ writeMode })
      await whileFailing([kv], () => store.setItem('k', 'newer'))
      // Sent nowhere yet. The copy there may be the only one, so it stays.
      await whileFailing([cloud], () => store.setItem('k', large))
      expect(store.pendingWrites()).toMatchObject([{ provider: 'cloudKit', value: large }])
      await whileFailing([kv], () => store.setItem('k', 'newest'))
      await store.setItem('k', larger)
      expect(await readings(store)).toEqual([larger, larger, larger])
      await store.flushOutbox()
      expect([...stored(), store.pendingWrites()]).toEqual([{}, { k: larger }, []])
    })
  })

  it('does not undo a removal that was still to be made there, before a small one was saved', async () => {
    await each(modes, async (writeMode) => {
      const { kv, cloud, store, stored } = outgrowing({ writeMode })
      await whileFailing([kv, cloud], () => store.removeItem('k'))
      await whileFailing([kv, cloud], () => store.setItem('k', 'newer'))
      await whileFailing([cloud], () => store.setItem('k', large))
      expect(store.pendingWrites()).toMatchObject([
        { provider: 'icloudKV', value: null }, { provider: 'cloudKit', value: large },
      ])
      await store.flushOutbox()
      expect(stored()).toEqual([{}, { k: large }])
    })
  })

  it('is read back while it is still to be sent', async () => {
    await each<Partial<CloudStoreOptions>>({
      'failover': {}, 'mirror': { writeMode: 'mirror' }, 'a resolver': { resolve: c => c.at(-1)!.value },
    }, async (options) => {
      const { kv, cloud, store } = outgrowing(options)
      await whileFailing([cloud], () => store.setItem('k', large))
      expect(await readings(store)).toEqual([large, large, large])
      // Nothing else has the key yet, so the older copy stays until then.
      expect(kv.dump()).toEqual({ k: small })
      await store.flushOutbox()
      expect(await readings(store)).toEqual([large, large, large])
      expect([kv.dump(), store.pendingWrites()]).toEqual([{}, []])
    })
  })

  it('is read back while the older copy is being removed, by a flush or a new save', async () => {
    for (const next of ['flush', 'save'])
      for (const writeMode of ['failover', 'mirror'] as const) {
        const { kv, cloud, store } = outgrowing({ writeMode })
        await whileFailing([cloud], () => store.setItem('k', large))
        const seen: (string | null)[] = []
        around(kv, 'removeItem', { before: async () => seen.push(...await readings(store)) })
        await (next === 'flush' ? store.flushOutbox() : store.setItem('k', larger))
        expect(new Set(seen)).toEqual(new Set([large]))
        expect(await store.getItem('k')).toBe(next === 'flush' ? large : larger)
        expect([kv.dump(), store.pendingWrites()]).toEqual([{}, []])
      }
  })

  it('leaves the older copy hidden until the key is removed, also if the app is killed meanwhile', async () => {
    await each(modes, async (writeMode) => {
      const { kv, cloud, open, store } = outgrowing({ writeMode })
      const seen: (string | null)[] = []
      around(kv, 'removeItem', { before: async () => {
        // CloudKit has failed by now, and its removal is to be queued.
        await wait(5)
        seen.push(...await readings(store), ...await readings(open()))
      } })
      await whileFailing([cloud], async () => {
        await store.setItem('k', large)
        await store.removeItem('k')
      })
      expect(new Set(seen)).toEqual(new Set([large]))
      expect(await readings(store)).toEqual([null, null, null])
      expect(kv.dump()).toEqual({})
      expect(store.pendingWrites())
        .toMatchObject([{ provider: 'cloudKit', key: 'k', value: null, lastErrorCode: offline.code }])
    })
  })

  it('is not removed for another user, who signs in while its removal runs', async () => {
    const { kv, cloud, store, dropped } = outgrowing()
    cloud.setAccountId('alice')
    around(kv, 'removeItem', { before: async () => {
      await wait(5)
      cloud.setAccountId('bob')
      cloud.emitAccountChange({ status: 'available', identityChanged: true })
    } })
    await whileFailing([cloud], async () => {
      await store.setItem('k', large)
      await store.removeItem('k')
    })
    expect(store.pendingWrites()).toEqual([])
    expect(dropped.map(({ reason, entry }) => [reason, entry.value]))
      .toEqual([['accountChanged', large], ['accountChanged', null]])
  })

  it('leaves the older copy hidden from a read that is overtaken by the next save', async () => {
    const { kv, cloud, store } = outgrowing()
    cloud.setAccountId('alice')
    // It answers after the save, which does not wait for it: every call has a question of its own.
    delete cloud.onAccountChange
    await whileFailing([cloud], () => store.setItem('k', large))
    kv.setFault('setItem', offline)
    let saved: Promise<void> | undefined
    cloud.getAccountId = async () => {
      if (saved == null) await (saved = store.setItem('k', 'new'))
      return 'alice'
    }
    expect(await store.getItem('k')).toBe('new')
    expect(saved).toBeDefined()
  })

  it('is read back after the app was killed before the older copy was removed', async () => {
    const { kv, cloud, open, store } = outgrowing()
    await whileFailing([cloud], () => store.setItem('k', large))
    const remove = kv.removeItem
    const killed = new Promise<void>((resolve) => {
      kv.removeItem = () => new Promise(() => resolve())
    })
    void store.flushOutbox()
    await killed
    kv.removeItem = remove

    const again = open()
    expect(await again.getItem('k')).toBe(large)
    await again.flushOutbox()
    expect([await again.getItem('k'), kv.dump()]).toEqual([large, {}])
  })

  it('and CloudKit at once does not bring back the copy there that is older still', async () => {
    const { providers: [, cloud], open, store, stored } = device(['icloudKV', 'cloudKit', 'googleDrive'], { tiering })
    await store.setItem('k', large)
    await store.setItem('k', small)
    const { started, release } = hold(cloud, 'removeItem')
    const save = store.setItem('k', huge)
    await started
    await wait(5)
    // Also if the app is killed at that moment.
    expect([...await readings(store), ...await readings(open())]).toEqual(Array(6).fill(small))
    release()
    await save
    expect(stored()).toEqual([{}, {}, { k: huge }])
  })

  it('does not take a newer small one with it when a flush delivers it', async () => {
    const { kv, cloud, store } = outgrowing()
    await whileFailing([cloud], () => store.setItem('k', large))
    around(cloud, 'setItem', { after: () => void store.setItem('k', 'newer') })
    await store.flushOutbox()
    await wait(1)
    expect(kv.dump()).toEqual({ k: 'newer' })
    expect(await readings(store)).toEqual(['newer', 'newer', 'newer'])
  })
})

it('a removal does not bring back an older copy that another provider still has', async () => {
  // Nothing has removed the large one since the value shrank: reads end before they get to it.
  const { cloud, store, stored } = outgrowing()
  await store.setItem('k', large)
  await store.setItem('k', small)
  expect(stored()).toEqual([{ k: small }, { k: large }])
  const seen: (string | null)[] = []
  around(cloud, 'removeItem', { before: async () => {
    await wait(5)
    seen.push(...await readings(store))
  } })
  await store.removeItem('k')
  expect(new Set(seen)).toEqual(new Set([small]))
  expect(await readings(store)).toEqual([null, null, null])
})

describe('a key that changes provider during a read', () => {
  /** Does something after the second provider has answered, and before the first one does. */
  function meanwhile({ kv, cloud }: ReturnType<typeof outgrowing>, act: (listing: number) => unknown): () => number {
    const list = cloud.getAllKeys
    let ofCloud: Promise<string[]>
    let listings = 0
    cloud.getAllKeys = () => ofCloud
    around(kv, 'getAllKeys', { before: async () => {
      listings += 1
      ofCloud = list()
      await ofCloud
      await act(listings)
    } })
    return () => listings
  }

  it('is in a listing, however often it moves', async () => {
    const setup = outgrowing()
    const { kv, store } = setup
    kv.seed({ other: small, gone: small })
    const count = meanwhile(setup, async (listing) => {
      await store.setItem('k', large)
      if (listing === 1) await store.setItem('other', large)
      await store.removeItem('gone')
      if (listing < 5) await store.setItem('k', small).then(() => store.removeItem('k'))
      await store.setItem('k', large)
    })
    expect((await store.getAllKeys()).sort()).toEqual(['k', 'other'])
    expect(count()).toBe(2)
  })

  it('does not have the listing made again when it is in there anyway', async () => {
    const setup = outgrowing()
    await setup.store.setItem('k', large)
    const count = meanwhile(setup, () => setup.store.setItem('k', small).then(() => setup.store.setItem('k', large)))
    expect(await setup.store.getAllKeys()).toEqual(['k'])
    expect(count()).toBe(1)
  })

  type Read = (store: CloudStore) => Promise<unknown>
  const reads: ['getItem' | 'multiGet' | 'getAllKeys', Read, unknown][] = [
    ['getItem', store => store.getItem('k'), 'new'],
    ['multiGet', store => store.multiGet(['k']), [['k', 'new']]],
    ['getAllKeys', store => store.getAllKeys(), ['k']],
  ]

  it('is found when it leaves the second provider for the first one after that was asked', async () => {
    for (const [method, read, expected] of reads) {
      const { providers: [a, b], store, stored } = device(['a', 'b'], { writeMode: 'mirror' })
      b.seed({ k: 'old' })
      b.setFault('setItem', full)
      let saved: Promise<void> | undefined
      around(a, method, { after: () => (saved ??= store.setItem('k', 'new')) })
      expect([method, await read(store)]).toEqual([method, expected])
      expect(stored()).toEqual([{ k: 'new' }, {}])
    }
  })

  it('is not read as a copy that was out of date before that', async () => {
    for (const [method, read] of reads.slice(0, 2)) {
      // Whichever copy the read gets to first, that of the key-value store goes while it runs.
      const versions = [`1${large}`, '2', `3${large}`]
      const resolve = (copies: { value: string }[]): string => copies.map(c => c.value).sort().at(-1)!
      const { providers: [kv], store } = device(['icloudKV', 'cloudKit'], { tiering, resolve })
      delete kv.getItemWithMeta
      delete kv.multiGetWithMeta
      for (const version of versions.slice(0, 2)) await store.setItem('k', version)
      const { started, release } = hold(kv, method)
      const late = read(store)
      await started
      await store.setItem('k', versions[2])
      release()
      expect(JSON.stringify([method, await late])).toContain(versions[2])

      // A copy that only a queued value has kept from being read is visible again.
      const { providers, store: queued } = device(['icloudKV', 'cloudKit', 'googleDrive'], { tiering })
      const [, cloud, drive] = providers
      await queued.setItem('k', large)
      await whileFailing([drive], () => queued.setItem('k', huge))
      let isSaved = false
      around(cloud, 'isAvailable', { before: async () => {
        if (isSaved) return
        isSaved = true
        await queued.setItem('k', 'new')
      } })
      expect(JSON.stringify([method, await read(queued)])).toContain('new')
    }
  })

  it('is found when a value that was only queued had the first provider passed over', async () => {
    for (const [method, read, expected] of reads) {
      const { cloud, store } = outgrowing({ writeMode: 'mirror' })
      await whileFailing([cloud], () => store.setItem('k', large))
      cloud.setFault('setItem', full)
      let found: Promise<unknown> | undefined
      let isReading = false
      // The large value is out of the queue once the older copy at CloudKit is removed. The
      // read begins before that, and gets to CloudKit after it.
      around(cloud, 'removeItem', { after: async () => {
        isReading = true
        found = read(store)
        await wait(1)
      } })
      around(cloud, 'isAvailable', { before: () => (isReading ? saved : undefined) })
      const saved = store.setItem('k', 'new')
      await saved
      expect([method, await found]).toEqual([method, expected])
    }
  })
})
