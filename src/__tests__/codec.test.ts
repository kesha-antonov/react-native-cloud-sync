import { ErrorCode } from '../errors'
import { cloudKitEncrypted } from '../providers/cloudKitEncrypted'
import { createMemoryProvider } from '../providers/memory'
import { createCloudStore } from '../store'
import type { ResolveFn, ValueCodec } from '../types'
import { codeOf, device, readings, whileFailing } from './device'
import { each, failureOf, native, onOwnClock, wait } from './fakes'

/** Values that the app encrypts itself, or has Apple encrypt. */

onOwnClock()

/** Stands in for a cipher that takes the key into account. A text ending in `!` has been tampered with. */
const cipher: ValueCodec = {
  encode: (value, key) => `enc(${key}:${value})`,
  decode: (stored, key) => {
    const [, of, value] = /^enc\((.*?):(.*)\)$/.exec(stored) ?? []
    if (of !== key) throw new Error('authentication tag mismatch')
    return value
  },
}

describe('a codec', () => {
  it('keeps the values from the providers and the disk, not the keys', async () => {
    const slow: ValueCodec = {
      encode: (value, key) => wait(1).then(() => cipher.encode(value, key)),
      decode: (stored, key) => wait(1).then(() => cipher.decode(stored, key)),
    }
    await each({ 'at once': cipher, 'with promises': slow }, async (codec) => {
      const { providers: [a], store, stored, written } = device(['a'], { codec })
      await store.setItem('k', 'plain')
      await store.multiSet([['l', '1']])
      expect(stored()).toEqual([{ k: 'enc(k:plain)', l: 'enc(l:1)' }])
      expect(await readings(store)).toEqual(['plain', 'plain', 'plain'])
      expect(await store.getAllKeys()).toEqual(['k', 'l'])

      await whileFailing([a], () => store.setItem('k', 'later'))
      expect(written()).toContain('enc(k:later)')
      expect(written()).not.toContain('"later"')
      // It is encrypted already.
      await store.flushOutbox()
      expect(stored()).toMatchObject([{ k: 'enc(k:later)' }])
    })
  })

  it('that cannot decode a value fails the read, however it is read', async () => {
    const { providers: [a], store } = device(['a'], { codec: cipher })
    a.seed({ k: 'enc(l:from another key)' })
    await expect(store.getItem('k'))
      .rejects.toMatchObject({ code: ErrorCode.UNKNOWN, provider: 'a', message: 'authentication tag mismatch' })
    expect(await codeOf(store.multiGet(['k']))).toBe(ErrorCode.UNKNOWN)
    expect(await codeOf(store.getAllItems())).toBe(ErrorCode.UNKNOWN)
  })

  it('that gives something else than text is refused, both ways', async () => {
    const nothing = undefined as unknown as string
    const { providers: [a], store } = device(['a'], {
      codec: { encode: () => nothing, decode: v => (v === 'x' ? nothing : v) },
    })
    a.seed({ k: 'precious', other: 'x' })
    await expect(store.setItem('k', 'v')).rejects.toThrow('codec.encode')
    expect(a.dump().k).toBe('precious')
    // Null would say that there is no such key.
    await expect(store.getItem('other')).rejects.toThrow('codec.decode')
    await expect(store.multiGet(['k', 'other'])).rejects.toMatchObject({ failures: [{ key: 'other' }] })
  })

  it('that cannot encode a value keeps only that one from being stored, and says why', async () => {
    const encode: ValueCodec['encode'] = (value, key) => {
      if (value === 'bad') throw new Error('not a note')
      return cipher.encode(value, key)
    }
    for (const writeMode of ['failover', 'mirror'] as const) {
      const { store, stored } = device(['a'], { writeMode, codec: { ...cipher, encode } })
      const why = { code: ErrorCode.UNKNOWN, message: 'not a note' }
      const save = (...entries: [string, string][]) => failureOf(store.multiSet(entries))
      expect(await save(['k', 'bad'], ['l', '1'])).toMatchObject({ failures: [{ key: 'k', error: why }] })
      expect(stored()).toEqual([{ l: 'enc(l:1)' }])
      expect(await save(['k', 'bad'], ['l', 'bad'])).toMatchObject({ ...why, failures: undefined })
      expect(await failureOf(store.setItem('k', 'bad'))).toMatchObject(why)
    }
  })

  it('has decoded what the resolver is asked about, and encodes a repair anew', async () => {
    const seen: string[][] = []
    const longest: ResolveFn = (copies) => {
      seen.push(copies.map(c => c.value))
      return copies.map(c => c.value).sort((x, y) => y.length - x.length)[0]
    }
    const { providers: [a, b], store, stored } = device(['a', 'b'], { codec: cipher, resolve: longest })
    a.seed({ k: 'enc(k:x)' })
    b.seed({ k: 'enc(k:longer)' })
    expect(await store.getItem('k')).toBe('longer')
    expect(seen).toEqual([['x', 'longer']])
    await wait(5)
    expect(stored()).toEqual([{ k: 'enc(k:longer)' }, { k: 'enc(k:longer)' }])
  })
})

describe('cloudKitEncrypted, where there is no iCloud Keychain', () => {
  it('says that it is not there, and why it never will be', async () => {
    native.setPlatform('android')
    expect(await cloudKitEncrypted.isAvailable()).toBe(false)
    const calls = [
      cloudKitEncrypted.getItem('k'), cloudKitEncrypted.setItem('k', 'v'), cloudKitEncrypted.removeItem('k'),
      cloudKitEncrypted.getAllKeys(), cloudKitEncrypted.multiGet!(['k']),
    ]
    for (const call of calls) {
      const error = await call.then(() => null, (e: Error) => e)
      expect(error).toMatchObject({ code: ErrorCode.UNSUPPORTED_PLATFORM, provider: 'cloudKitEncrypted' })
      expect(error!.message).toMatch(/iCloud Keychain.*codec/s)
    }
  })

  it('does not keep the store from using the others', async () => {
    native.setPlatform('android')
    const memory = createMemoryProvider()
    for (const writeMode of ['failover', 'mirror'] as const) {
      const store = createCloudStore({ providers: ['cloudKitEncrypted', 'memory'], writeMode })
      store.registerProvider(memory)
      await store.setItem(writeMode, 'v')
      expect(await store.getItem(writeMode)).toBe('v')
      store.dispose()
    }
    expect(memory.dump()).toEqual({ failover: 'v', mirror: 'v' })
  })
})
