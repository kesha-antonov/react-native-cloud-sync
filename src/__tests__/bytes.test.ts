/// <reference types="node" />
import { createHash } from 'crypto'

import { base64ToBytes, bytesToBase64 } from '../internal/base64'
import { sha256 } from '../internal/sha256'

// Node says what is right. The package can't use it: Hermes has neither
// `Buffer` nor `crypto`. The reference above brings in the types for this file
// only, tsconfig's `types` is `["jest"]` on purpose.
const bytesOf = (length: number): Uint8Array => Uint8Array.from({ length }, (_, i) => (i * 7) % 256)
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex')

describe('base64', () => {
  it('is the same as Node\'s in both directions, for every padding and every byte', () => {
    // 6144 bytes fill the block it encodes at a time.
    for (const length of [0, 1, 2, 3, 4, 5, 6, 7, 8, 257, 6143, 6144, 6145, 20_000]) {
      const text = Buffer.from(bytesOf(length)).toString('base64')
      expect(bytesToBase64(bytesOf(length))).toBe(text)
      expect(base64ToBytes(text)).toEqual(bytesOf(length))
      // Some file libraries break long lines, and some leave the padding out.
      expect(base64ToBytes(text.replace(/(.{4})/g, '$1\n').replace(/=/g, ''))).toEqual(bytesOf(length))
    }
  })

  it('refuses what is not base64 instead of decoding garbage', () => {
    for (const text of ['AA*A', 'AAAA\u00FFAAA', 'AAAAAA*', 'AAAAA'])
      expect(() => base64ToBytes(text)).toThrow(TypeError)
  })
})

it('sha256 is the same as Node\'s for every length around the block size, also in a larger buffer', () => {
  expect(hex(sha256(Uint8Array.from([97, 98, 99]))))
    .toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  for (let length = 0; length <= 260; length += 1) {
    const message = bytesOf(length + 10).subarray(7, 7 + length)
    const before = hex(message)
    expect(hex(sha256(message))).toBe(createHash('sha256').update(message).digest('hex'))
    expect(hex(message)).toBe(before)
  }
})
