import { ErrorCode } from '../errors'
import { abortableRequest, pause, withTimeout } from '../internal/timeout'
import { each } from './fakes'

beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

it('withTimeout() gives up after the time it is told, and leaves no timer behind', async () => {
  const stop = jest.fn()
  const late = expect(withTimeout(new Promise(() => undefined), 1000, 'a', stop))
    .rejects.toMatchObject({ code: ErrorCode.TIMEOUT, provider: 'a' })
  jest.advanceTimersByTime(999)
  expect(stop).not.toHaveBeenCalled()
  jest.advanceTimersByTime(1)
  await late
  expect(stop).toHaveBeenCalledTimes(1)

  await expect(withTimeout(Promise.resolve('ok'), 1000)).resolves.toBe('ok')
  await expect(withTimeout(Promise.reject(new Error('no')), 1000)).rejects.toThrow('no')
  // From a provider written in plain JavaScript.
  await expect(withTimeout('ok' as unknown as Promise<string>, 1000)).resolves.toBe('ok')
  for (const ms of [0, -1, NaN, Infinity]) await expect(withTimeout(Promise.resolve('ok'), ms)).resolves.toBe('ok')
  expect(jest.getTimerCount()).toBe(0)
})

it('a request and a pause end as soon as their signal is aborted, and leave nothing behind', async () => {
  let requests = 0
  const send = ({ signal }: { signal?: AbortSignal }): Promise<void> => {
    requests += 1
    return new Promise((_, reject) => signal!.addEventListener('abort', () => reject(new Error('aborted'))))
  }
  await each<(signal: AbortSignal) => Promise<void>>({
    'a request': signal => abortableRequest(send, 1000, 'a', signal),
    'a pause': signal => pause(1000, signal, 'a'),
  }, async (start) => {
    const app = new AbortController()
    const stopListening = jest.spyOn(app.signal, 'removeEventListener')
    const running = start(app.signal)
    app.abort()
    // One that begins after that is never sent.
    for (const work of [running, start(app.signal)])
      await expect(work).rejects.toMatchObject({ code: ErrorCode.CANCELLED, provider: 'a' })
    expect(stopListening).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
  })
  expect(requests).toBe(1)

  const over = jest.fn()
  const waiting = pause(1000).then(over)
  await jest.advanceTimersByTimeAsync(999)
  expect(over).not.toHaveBeenCalled()
  await jest.advanceTimersByTimeAsync(1)
  await waiting
})
