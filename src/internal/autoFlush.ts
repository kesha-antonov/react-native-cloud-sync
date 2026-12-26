import { AppState } from 'react-native'

import type { Unsubscribe } from '../types'

/**
 * When the store should try to drain its outbox by itself.
 *
 * A durable queue with no trigger is only half a feature: every retryable
 * failure is captured correctly and then sits there until the app remembers to
 * call `flushOutbox()`. Most apps wire that to the same two moments, so the
 * store can do it for them.
 *
 * Deliberately *not* network-aware. Detecting a reconnect needs
 * `@react-native-community/netinfo`, and taking a dependency on it to save one
 * line in the host app is a bad trade - it would be installed for every user of
 * this package whether or not they wanted it. Call `flushOutbox()` from your
 * own NetInfo listener for that; foreground plus a slow interval already covers
 * the common case, since an app that regained connectivity is nearly always
 * about to be foregrounded anyway.
 */
export interface AutoFlushConfig {
  /**
   * Flush when the app returns to the foreground. Default true.
   *
   * The single highest-value trigger: a write queued offline is most likely to
   * succeed the next time the user opens the app.
   */
  onForeground?: boolean
  /**
   * Also flush on this interval while the app is in the foreground. Default
   * 60000. Set 0 to disable.
   *
   * Backoff already governs *whether* an individual entry is retried, so this
   * only decides how often the queue is looked at. A tick with nothing due reads
   * a small JSON blob, and nothing else unless the app listens to
   * `onAccountChange` of a store with Google Drive or CloudKit over REST. Those
   * are asked who is signed in then, as they do not say so by themselves.
   */
  intervalMs?: number
}

const DEFAULT_INTERVAL_MS = 60_000

/**
 * How long after creation to try what an earlier run left queued. Stores are
 * usually created at module scope, before the app has configured its providers.
 */
const START_DELAY_MS = 2_000

/**
 * Wires `flush` to app foreground and to a timer. Returns an unsubscribe.
 *
 * Failures are swallowed on purpose: this is a background retry nobody is
 * waiting on, and the store already reports every failure through `onError`
 * and `onDropped`. Letting a rejection escape a timer callback would surface as
 * an unhandled rejection warning for something the app deliberately deferred.
 */
export function attachAutoFlush(
  flush: () => Promise<unknown>,
  config: AutoFlushConfig = {}
): Unsubscribe {
  const onForeground = config.onForeground ?? true
  const intervalMs = config.intervalMs ?? DEFAULT_INTERVAL_MS

  const safeFlush = (): void => {
    void flush().catch(() => undefined)
  }

  // "While the app is in the foreground": a timer can still fire in the
  // background (headless JS, a background fetch window), and a flush there
  // spends the user's background budget on network nobody is waiting for.
  // An unknown state is treated as foreground so the interval never
  // silently stops working.
  const flushIfActive = (): void => {
    const state = AppState.currentState
    if (state != null && state !== 'active' && state !== 'unknown') return
    safeFlush()
  }

  // Launching the app is not a transition to the foreground, so without this a
  // write queued yesterday waited for the first interval tick.
  const startTimer = setTimeout(flushIfActive, START_DELAY_MS)
  startTimer.unref?.()

  let timer: ReturnType<typeof setInterval> | null = null
  let appStateSub: { remove: () => void } | null = null

  if (intervalMs > 0) {
    timer = setInterval(flushIfActive, intervalMs)
    // A pending retry must never be the reason a process stays alive.
    timer.unref?.()
  }

  if (onForeground) {
    let previous = AppState.currentState
    appStateSub = AppState.addEventListener('change', (next) => {
      // Only the transition *into* active, not every state event - iOS emits
      // `inactive` on the way through, and flushing twice per foreground would
      // double the request rate for no benefit.
      if (next === 'active' && previous !== 'active') safeFlush()
      previous = next
    })
  }

  return () => {
    clearTimeout(startTimer)
    if (timer != null) clearInterval(timer)
    timer = null
    appStateSub?.remove()
    appStateSub = null
  }
}
