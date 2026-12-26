import {
  batchError, CloudSyncError, ErrorCode, isCancelled, isCloudSyncError, isRetryable, normalizeError, requiresUserAction,
} from '../errors'

const INFO = {
  retryAfterMs: 2500, limitBytes: 10, actualBytes: 20, serverValue: 'theirs', provider: 'cloudKit',
  serverErrorCode: 'EXISTS',
}

/** What React Native makes of a native rejection. */
const bridged = (fields: object): Error => Object.assign(new Error('said so'), { code: 'ERR_CONFLICT', ...fields })

describe('CloudSyncError', () => {
  it('is known by its class, and by its shape where the bridge lost the class', () => {
    const e = new CloudSyncError(ErrorCode.TIMEOUT, 'late')
    expect(e).toBeInstanceOf(CloudSyncError)
    expect(e).toBeInstanceOf(Error)
    expect(e.name).toBe('CloudSyncError')
    expect(isCloudSyncError(e)).toBe(true)
    expect(isCloudSyncError({ code: 'ERR_TIMEOUT' })).toBe(true)
  })

  it('says whether to try again, to ask the user, or neither', () => {
    const those = (is: (e: unknown) => boolean): ErrorCode[] => Object.values(ErrorCode).filter(code => is({ code }))
    expect(those(isRetryable).sort()).toEqual([
      ErrorCode.ACCOUNT_UNAVAILABLE, ErrorCode.ACCOUNT_UNDETERMINED, ErrorCode.NETWORK_UNAVAILABLE,
      ErrorCode.RATE_LIMITED, ErrorCode.TIMEOUT,
    ].sort())
    expect(those(requiresUserAction).sort()).toEqual([
      ErrorCode.ACCOUNT_RESTRICTED, ErrorCode.AUTH_EXPIRED, ErrorCode.NOT_SIGNED_IN, ErrorCode.QUOTA_EXCEEDED,
    ].sort())
    expect(those(isCancelled)).toEqual([ErrorCode.CANCELLED])
    for (const other of [null, undefined, 'ERR_TIMEOUT', new Error('x'), { code: 'EPIPE' }, { code: 7 }])
      for (const is of [isCloudSyncError, isRetryable, requiresUserAction, isCancelled]) expect(is(other)).toBe(false)
  })
})

describe('normalizeError', () => {
  // `errorData` of a rejection keeps the NSError's dictionary nested under
  // `userInfo`, and some paths of the bridge turn its numbers into strings.
  it('reads what the native side says, from the top level first and then from userInfo', () => {
    const nested = bridged({ userInfo: { ...INFO, retryAfterMs: '2500', actualBytes: '20' } })
    expect(normalizeError(nested, 'icloudKV'))
      .toMatchObject({ code: ErrorCode.CONFLICT, message: 'said so', ...INFO, cause: nested })

    const failures = [{ key: 'k', error: new CloudSyncError(ErrorCode.TIMEOUT, 'late') }]
    const other = Object.fromEntries(Object.entries(INFO).map(([name, v]) => [name, typeof v === 'number' ? 1 : 'x']))
    expect(normalizeError(bridged({ ...INFO, failures, userInfo: other }))).toMatchObject({ ...INFO, failures })
  })

  it('makes do with an error that says little or nonsense', () => {
    const odd = { code: 'ERR_UNKNOWN', userInfo: 'nope', failures: 'nope', retryAfterMs: 'soon', limitBytes: Infinity }
    expect(normalizeError(odd, 'cloudKit')).toMatchObject({
      message: 'ERR_UNKNOWN', provider: 'cloudKit', failures: undefined, retryAfterMs: undefined, limitBytes: undefined,
    })
    expect(normalizeError({ code: 'ERR_UNKNOWN', userInfo: null }).provider).toBeUndefined()
  })

  it('keeps an error it does not know as the cause, and one of its own as it is', () => {
    const boom = new Error('boom')
    expect(normalizeError(boom, 'googleDrive'))
      .toMatchObject({ code: ErrorCode.UNKNOWN, message: 'boom', provider: 'googleDrive', cause: boom })
    expect(normalizeError('just text')).toMatchObject({ code: ErrorCode.UNKNOWN, message: 'just text' })
    const own = new CloudSyncError(ErrorCode.TIMEOUT, 'late')
    expect(normalizeError(own, 'googleDrive')).toBe(own)
  })
})

it('batchError says what the first failure said, and names all of them', () => {
  const first = new CloudSyncError(ErrorCode.CONFLICT, 'changed', INFO)
  const failures = [{ key: 'a', error: first }, { key: 'b', error: new CloudSyncError(ErrorCode.TIMEOUT, 'late') }]
  expect(batchError(failures)).toMatchObject({
    code: ErrorCode.CONFLICT, message: 'changed (and 1 more of this batch failed)', ...INFO, failures, cause: first,
  })
  expect(batchError(failures.slice(0, 1)).message).toBe('changed')
})
