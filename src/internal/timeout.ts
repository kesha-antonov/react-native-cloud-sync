import { cancelled, ErrorCode, isCloudSyncError, timedOut } from '../errors'

/**
 * Rejects with {@link ErrorCode.TIMEOUT} if `promise` has not settled in time.
 *
 * React Native's `fetch` has no default timeout, and neither does CloudKit's
 * native stack, so an unanswered socket hangs an operation forever. That is
 * worse than an error: the store calls `isAvailable()` before every operation,
 * so one hung probe stalls reads and writes that would otherwise have fallen
 * through to a working provider.
 *
 * The underlying work is *not* cancelled - a promise cannot be. This only stops
 * the caller waiting on it, which is why the timeout error is classified as
 * retryable rather than as a failure. Pass `onTimeout` to stop work that can be
 * stopped, such as aborting a `fetch`.
 */
export function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  provider?: string,
  onTimeout?: () => void
): Promise<T> {
  if (!Number.isFinite(ms) || ms <= 0) return promise

  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(timedOut(ms, provider))
      onTimeout?.()
    }, ms)

    // A provider written in plain JavaScript may answer without a promise.
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: Error) => {
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

/**
 * Whether less than `ms` have passed since `at`. Not if that is still to come:
 * the clock of the device has been set back then, and nobody can tell.
 */
export function isRecent(at: number, ms: number): boolean {
  const passed = Date.now() - at
  return passed >= 0 && passed < ms
}

/** Whether an operation was given up on, as opposed to having failed. */
export function isTimeout(e: unknown): boolean {
  return isCloudSyncError(e) && e.code === ErrorCode.TIMEOUT
}

/**
 * Calls a function the app has supplied, and stops waiting for it after `ms`.
 *
 * Requests wait for one another, so a promise that never settles, such as a
 * sign-in prompt nobody answers, would hold up everything behind it for good.
 * The function is called before this returns.
 */
export async function callApp<T>(fn: () => Promise<T> | T, ms: number, provider?: string): Promise<T> {
  const answer = fn()
  if (typeof (answer as Partial<Promise<T>> | null | undefined)?.then !== 'function') return answer
  return await withTimeout(answer as Promise<T>, ms, provider)
}

/**
 * Runs a request that gives up after `ms`, or when `signal` is aborted, and is
 * aborted itself when it does.
 *
 * `send` covers the whole exchange, reading the body included: a server that
 * answers with headers and then stalls used to hang the caller for good.
 *
 * Aborting matters for writes. A request the caller has stopped waiting for can
 * still reach the server minutes later and land on top of a newer value.
 */
export function abortableRequest<T>(
  send: (init: { signal?: AbortSignal }) => Promise<T>,
  ms: number,
  provider?: string,
  signal?: AbortLike
): Promise<T> {
  if (signal?.aborted === true) return Promise.reject(cancelled(provider))
  const controller = typeof AbortController === 'undefined' ? null : new AbortController()
  const abort = (): void => controller?.abort()
  const request = withTimeout(send(controller == null ? {} : { signal: controller.signal }), ms, provider, abort)
  return unlessAborted(request, signal, provider, abort)
}

/**
 * What `promise` settles with, or {@link ErrorCode.CANCELLED} as soon as the
 * signal is aborted. One that was aborted before is not noticed here.
 */
export async function unlessAborted<T>(
  promise: Promise<T>, signal: AbortLike | undefined, provider?: string, onAbort?: () => void
): Promise<T> {
  if (signal == null) return await promise
  let cancel!: () => void
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => {
      reject(cancelled(provider))
      onAbort?.()
    }
    signal.addEventListener('abort', cancel)
  })
  try {
    return await Promise.race([promise, aborted])
  }
  finally {
    signal.removeEventListener('abort', cancel)
  }
}

/** Waits for `ms`, or rejects with {@link ErrorCode.CANCELLED} as soon as the signal is aborted. */
export async function pause(ms: number, signal?: AbortLike, provider?: string): Promise<void> {
  throwIfAborted(signal, provider)
  let timer: ReturnType<typeof setTimeout> | undefined
  const passed = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms)
  })
  await unlessAborted(passed, signal, provider, () => clearTimeout(timer))
}

/**
 * The subset of `AbortSignal` this package needs.
 *
 * Typed structurally rather than as the DOM `AbortSignal` so a caller can pass
 * one from any polyfill, and so the package does not require `lib.dom` to be in
 * a consumer's `tsconfig`.
 */
export interface AbortLike {
  readonly aborted: boolean
  addEventListener: (type: 'abort', listener: () => void) => void
  removeEventListener: (type: 'abort', listener: () => void) => void
}

/** Throws {@link ErrorCode.CANCELLED} if the signal is already aborted. */
export function throwIfAborted(signal: AbortLike | undefined, provider?: string): void {
  if (signal?.aborted === true) throw cancelled(provider)
}
