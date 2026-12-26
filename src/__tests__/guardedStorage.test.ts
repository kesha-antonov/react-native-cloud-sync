import type { CloudSyncError } from '../errors'
import { guardStorage } from '../internal/guardedStorage'

function setUp(initial: Record<string, string> = {}) {
  const disk = new Map(Object.entries(initial))
  const broken = { read: false, write: false }
  const failures: CloudSyncError[] = []
  const guarded = guardStorage({
    getString: (key) => {
      if (broken.read) throw new Error('locked')
      return disk.get(key)
    },
    set: (key, value) => {
      if (broken.write) throw new Error('disk full')
      disk.set(key, value)
    },
  }, ['a', 'b'], e => failures.push(e))
  return { disk, broken, failures, guarded }
}

describe('guardStorage', () => {
  it('goes on with what the storage would not take, and stores it later', () => {
    const { disk, broken, failures, guarded } = setUp({ a: '1' })
    expect([guarded.open(), guarded.open(), guarded.get('a'), guarded.get('b')]).toEqual([true, false, '1', null])
    broken.write = true
    guarded.set('a', '2')
    guarded.set('a', '3')
    guarded.retry()
    expect([guarded.get('a'), disk.get('a')]).toEqual(['3', '1'])
    // Told once, however often it fails.
    expect(failures).toMatchObject([{ code: 'ERR_UNKNOWN', cause: { message: 'disk full' } }])

    broken.write = false
    guarded.retry()
    expect([guarded.get('a'), disk.get('a')]).toEqual(['3', '3'])
    // Somebody else over the same storage is seen again.
    disk.set('a', 'theirs')
    expect(guarded.get('a')).toBe('theirs')

    // It worked in between, so the next failure is told again.
    broken.write = true
    guarded.set('a', '4')
    expect(failures).toHaveLength(2)
  })

  it('answers with the last known value while the storage cannot be read', () => {
    const { disk, broken, failures, guarded } = setUp({ a: '1' })
    guarded.open()
    broken.read = true
    expect([guarded.get('a'), guarded.get('a')]).toEqual(['1', '1'])
    expect(failures).toMatchObject([{ code: 'ERR_UNKNOWN', cause: { message: 'locked' } }])
    broken.read = false
    disk.set('a', '2')
    expect(guarded.get('a')).toBe('2')
    broken.read = true
    guarded.get('a')
    expect(failures).toHaveLength(2)
  })

  it('writes over nothing it could not read yet, and gives that only when it is opened', () => {
    const { disk, broken, failures, guarded } = setUp({ a: 'left by an earlier run' })
    broken.read = true
    expect([guarded.open(), guarded.isOpen(), guarded.get('a')]).toEqual([false, false, null])
    guarded.set('a', 'new')
    broken.read = false
    guarded.retry()
    expect([guarded.get('a'), disk.get('a')]).toEqual(['new', 'left by an earlier run'])
    expect([guarded.open(), guarded.isOpen(), guarded.get('a')]).toEqual([true, true, 'left by an earlier run'])
    guarded.retry()
    guarded.set('a', 'both')
    expect(disk.get('a')).toBe('both')
    expect(failures).toHaveLength(1)
  })

  it('does not take a promise or a number for an answer', async () => {
    const setUpWith = (getString: () => unknown, set: () => unknown) => {
      const failures: string[] = []
      const storage = { getString: getString as () => string, set: set }
      const guarded = guardStorage(storage, ['a'], e => failures.push((e.cause as Error).message))
      guarded.open()
      guarded.set('a', '2')
      guarded.retry()
      return { failures, value: guarded.get('a') }
    }
    for (const [answer, what] of [[Promise.resolve('1'), 'a promise'], [1, 'a value of type number']] as const) {
      const set = jest.fn()
      expect(setUpWith(() => answer, set)).toEqual({ failures: [expect.stringContaining(what)], value: '2' })
      expect(set).not.toHaveBeenCalled()
    }
    // Nor for having stored it. That it fails in the end is nobody's to catch.
    const set = jest.fn(() => Promise.reject(new Error('disk full')))
    expect(setUpWith(() => '1', set)).toEqual({ failures: [expect.stringContaining('promise')], value: '2' })
    expect(set).toHaveBeenCalledTimes(2)
    await new Promise(setImmediate)
  })
})
