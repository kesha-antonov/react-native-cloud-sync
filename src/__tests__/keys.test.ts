import { createHash } from 'crypto'
import { checkKey, sanitizeKey, SANITIZED_SUFFIX_BYTES } from '../internal/keys'
import type { ProviderName } from '../types'

const all: ProviderName[] = ['icloudKV', 'cloudKit', 'googleDrive']
const reason = (key: string, providers: ProviderName[]): string | undefined => checkKey(key, providers)?.reason

describe('checkKey', () => {
  it('applies the rules of the providers that are used, and names the one to blame', () => {
    expect(checkKey('settings.theme_v2-1', all)).toBeNull()
    for (const provider of ['cloudKit', 'cloudKitEncrypted'] as const) {
      const blamed = (key: string) => checkKey(key, ['icloudKV', 'googleDrive', provider])
      for (const key of ['auth/user/v1', 'caf\u00E9', 'a b'])
        expect(blamed(key)).toMatchObject({ provider, reason: expect.stringContaining('ASCII letters') as string })
      expect(blamed('_x')).toMatchObject({ provider, reason: expect.stringContaining('reserves') as string })
    }
    // A key of an app that never used CloudKit may have been stored for years.
    for (const key of ['auth/user/v1', 'caf\u00E9', '_x', 'a b', '\uD83D\uDE00'])
      expect(checkKey(key, ['icloudKV', 'googleDrive', 'mine'])).toBeNull()
  })

  it('counts bytes for the key-value store and characters for CloudKit', () => {
    expect(checkKey('k'.repeat(64), all)).toBeNull()
    expect(checkKey('\u00E9'.repeat(32), ['icloudKV'])).toBeNull()
    expect(checkKey('\u00E9'.repeat(33), ['icloudKV']))
      .toMatchObject({ provider: 'icloudKV', reason: expect.stringContaining('(got 66)') as string })
    expect(checkKey('k'.repeat(255), ['cloudKit'])).toBeNull()
    expect(checkKey('k'.repeat(256), ['cloudKit']))
      .toMatchObject({ provider: 'cloudKit', reason: expect.stringContaining('(got 256)') as string })
    expect(checkKey('k'.repeat(1000), ['googleDrive'])).toBeNull()
  })

  it('takes nothing that is no text, whoever is to store it', () => {
    for (const key of ['', undefined, null, 5])
      expect(checkKey(key as string, ['mine'])).toEqual({ provider: null, reason: 'a key must be a non-empty string' })
    for (const key of ['half \uD83D', 'half \uDE00', '\uD83Da', '\uDE00\uD83D'])
      expect(reason(key, ['mine'])).toContain('surrogate')
  })
})

describe('sanitizeKey', () => {
  const awkward = ['a b', '', '///', '__internal', '\uD83D\uDE00 report', 'half \uD83D', 'My Report (2024).pdf']

  it('leaves alone what is fine, and makes a key of anything else', () => {
    expect(sanitizeKey('settings.theme_v2-1')).toBe('settings.theme_v2-1')
    for (const raw of [...awkward, 'x'.repeat(200)]) expect(checkKey(sanitizeKey(raw), all)).toBeNull()
  })

  it('never gives two texts the same key', () => {
    const rewritten = sanitizeKey('a b')
    const long = 'x'.repeat(80)
    const texts = ['a b', 'a-b', 'a_b', 'a/b', rewritten, `${long}-1`, `${long}-2`, ...awkward.slice(1)]
    expect(new Set(texts.map(raw => sanitizeKey(raw))).size).toBe(texts.length)
  })

  // Another version, or another program, has to come to the same key.
  it('ends a key it has changed in 100 bits of the SHA-256 of the text', () => {
    for (const raw of [...awkward, 'x'.repeat(200)]) {
      const hash = createHash('sha256').update(Buffer.from(raw, 'utf16le').swap16()).digest('hex')
      const bits = BigInt(`0x${hash.slice(0, 25)}`).toString(2).padStart(100, '0')
      const base32 = bits.replace(/.{5}/g, group => 'abcdefghijklmnopqrstuvwxyz234567'[parseInt(group, 2)])
      expect(sanitizeKey(raw)).toMatch(new RegExp(`^[A-Za-z0-9.-]*--${base32}$`))
    }
    expect(sanitizeKey('My Report (2024).pdf')).toMatch(/^My-Report-/)
  })

  it('keeps to the length it is given, if that leaves room for the hash', () => {
    for (const max of [SANITIZED_SUFFIX_BYTES, 30, 64])
      for (const raw of ['x'.repeat(200), 'a b'.repeat(50)]) {
        const key = sanitizeKey(raw, max)
        expect(key.length).toBeLessThanOrEqual(max)
        expect(checkKey(key, all)).toBeNull()
      }
    expect(sanitizeKey('x'.repeat(40), 40)).toBe('x'.repeat(40))
    expect(() => sanitizeKey('a', SANITIZED_SUFFIX_BYTES - 1)).toThrow(RangeError)
  })
})
