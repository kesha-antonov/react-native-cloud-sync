import { ErrorCode } from '../errors'
import { createMemoryProvider } from '../providers/memory'
import { onOwnClock, wait } from './fakes'

/** The provider that apps test with, from `react-native-cloud-sync/testing`. */

onOwnClock()

describe('the memory provider', () => {
  it('fails the way it is told to, for as long as it is told to, and counts what it is asked', async () => {
    const offline = { code: ErrorCode.NETWORK_UNAVAILABLE }
    const mem = createMemoryProvider({
      initial: { k: 'v', other: 'v' }, faults: { getItem: { ...offline, times: 2, only: key => key === 'k' } },
    })
    await expect(mem.getItem('k')).rejects.toMatchObject({ ...offline, provider: 'memory' })
    expect(await mem.getItem('other')).toBe('v')
    await expect(mem.multiGet!(['other', 'k'])).rejects.toMatchObject(offline)
    expect(await mem.multiGet!(['k', 'none'])).toEqual(['v', null])
    mem.setFault('getItem', { ...offline, times: 1 })
    await expect(mem.getItem('none')).rejects.toMatchObject(offline)
    expect(await mem.getItem('none')).toBeNull()

    const refusal = { code: ErrorCode.CONFLICT, retryAfterMs: 5, limitBytes: 1, actualBytes: 2, serverValue: 'theirs' }
    mem.setFault('setItem', refusal)
    await expect(mem.setItem('k', 'w')).rejects.toMatchObject(refusal)
    mem.setFault('setItem', null)
    await mem.multiSet!([['k', 'w']])
    expect(await mem.multiGetWithMeta!(['k', 'other'])).toEqual(
      ['w', 'v'].map(value => ({ value, modifiedAt: expect.any(Number) as number }))
    )
    expect(mem.calls).toEqual({ getItem: 7, setItem: 2, removeItem: 0, getAllKeys: 0, getAccountStatus: 0 })

    const slow = createMemoryProvider({ latencyMs: 20 }).getItem('k')
    expect(await Promise.race([slow, wait(5).then(() => 'later')])).toBe('later')
  })

  it('says how the account is and tells listeners of changes, until they stop or all is reset', async () => {
    const mem = createMemoryProvider({ initial: { k: 'v' }, accountStatus: 'temporarilyUnavailable' })
    const seen: unknown[] = []
    const listen = () => [mem.onRemoteChange!(e => seen.push(e)), mem.onAccountChange!(e => seen.push(e))]
    const change = (): void => {
      mem.emitAccountChange({ identityChanged: true })
      mem.emitRemoteChange({})
      mem.emitRemoteChange({ keys: ['k'], reason: 'quotaViolation' })
      mem.emitAccountChange({ status: 'noAccount' })
    }
    const stops = listen()
    change()
    expect(seen.splice(0)).toEqual([
      { status: 'temporarilyUnavailable', identityChanged: true, provider: 'memory' },
      { keys: [], reason: 'serverChange', provider: 'memory' },
      { keys: ['k'], reason: 'quotaViolation', provider: 'memory' },
      { status: 'noAccount', identityChanged: false, provider: 'memory' },
    ])
    expect(await mem.getAccountStatus()).toBe('noAccount')
    for (const stop of stops) stop()
    change()
    expect(seen).toEqual([])
    listen()
    mem.setFault('getAccountStatus', { code: ErrorCode.TIMEOUT })
    mem.setAvailable(false)
    mem.setAccountId('alice')
    mem.reset()
    const now = [mem.isAvailable(), mem.getAccountStatus(), mem.getAccountId!(), mem.getAllKeys()]
    expect(await Promise.all<unknown>(now)).toEqual([true, 'available', null, []])
    expect(mem.calls).toMatchObject({ getAccountStatus: 1, getAllKeys: 1 })
    change()
    expect(seen).toEqual([])
  })
})
