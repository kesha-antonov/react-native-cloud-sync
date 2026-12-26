import { isCloudSyncError } from '../errors'
import type { ItemWithMeta } from '../types'
import { isAboutTheCall } from './batches'
import { mapLimit, MAX_WAIT_MS, READ_CONCURRENCY, WRITE_CONCURRENCY } from './concurrency'

interface Waiter<Out> {
  resolve: (value: Out) => void
  reject: (error: unknown) => void
}

interface Call<In, Out> extends Waiter<Out> {
  item: In
}

/** Calls that went out together. */
interface Flight {
  /** How many of them have no answer yet. */
  left: number
  keys: Set<string>
}

interface Entry<In, Out> {
  item: In
  waiters: Waiter<Out>[]
  flight: Flight
}

export interface CoalesceOptions<In, Out> {
  /** The key an item is about. Calls for one key that go out together share one item, the last one given. */
  keyOf: (item: In) => string
  /** What a call on its own does. */
  one: (item: In) => Promise<Out>
  /** The same for several items in one request, answering in the order asked. */
  many: (items: In[]) => Promise<Out[]>
  /** How many `one` calls run at a time when a batch has to be taken apart. */
  limit: number
  /**
   * What an item gets when the batch failed for other items and did not name
   * this one. A write went through, so it passes a function that just answers.
   * A read has no value to hand over: without this, such items are asked for
   * again, together.
   */
  unnamed?: (item: In) => Promise<Out>
  /**
   * What calls must have in common to go out together. Without it all of them
   * do. A call for which it rejects goes out on its own.
   */
  groupOf?: (item: In) => Promise<unknown>
  /**
   * Tells items apart that cannot share a request though they are about the
   * same keys, a write and a removal for example. Each kind gets its own
   * request, side by side with the others.
   */
  kindOf?: (item: In) => unknown
  /**
   * For how many calls, or batches of them, the answer may be on its way before
   * further ones wait for it. For a service that takes only so many requests at
   * once anyway: waiting then costs nothing, and what has gathered meanwhile
   * goes out in one request. Without it nothing waits.
   */
  atOnce?: number
  /**
   * For writes: what is asked for last has to stay. A call then never goes out
   * while an earlier one for its key is on its way, however long that takes.
   */
  inOrder?: boolean
  /**
   * Takes the items of a turn that have to wait and gives them back with what
   * they need to go out later than they were made: somebody else may be signed
   * in by then.
   */
  hold?: (items: In[]) => In[]
}

/** The items that pass, and the rest. */
function split<T>(items: T[], passes: (item: T) => boolean): [T[], T[]] {
  const passing: T[] = []
  const rest: T[] = []
  for (const item of items) (passes(item) ? passing : rest).push(item)
  return [passing, rest]
}

/** The items by what `nameOf` calls them, in the order they came. */
function grouped<T>(items: T[], nameOf: (item: T, index: number) => unknown): T[][] {
  const groups = new Map<unknown, T[]>()
  items.forEach((item, i) => {
    const name = nameOf(item, i)
    const group = groups.get(name)
    if (group == null) groups.set(name, [item])
    else group.push(item)
  })
  return [...groups.values()]
}

/**
 * Lets calls for single keys go out as one batch.
 *
 * A screen that mounts thirty hooks reads thirty keys at once, and a loop over
 * `setItem` writes as many. Each used to be a request of its own, and CloudKit
 * works through the writes to one zone one after another whatever the client
 * does: fifty saves at once took as long as fifty in a row. One request for all
 * of them takes about as long as one save.
 *
 * Calls made in the same turn go out together, as soon as it ends: a call on
 * its own goes out exactly as before, at the same moment. With `atOnce`, calls
 * also gather while that many are on their way. They would have to wait for
 * those on the server otherwise. That is the case of writes that each follow
 * something else, such as a codec at work or the write to another provider, and
 * so never start in the same turn.
 *
 * Each caller still gets the answer for its own key. When the batch fails for a
 * reason that may lie with one item, the items are sent again one by one to
 * find out.
 */
export function coalesce<In, Out>(options: CoalesceOptions<In, Out>): (item: In) => Promise<Out> {
  const { keyOf, one, many, limit, unnamed, groupOf, kindOf, hold, inOrder = false, atOnce = Infinity } = options
  /** The calls of this turn. */
  let gathering: Call<In, Out>[] | null = null
  let waiting: Call<In, Out>[] = []
  const flights = new Set<Flight>()
  let overdue: ReturnType<typeof setTimeout> | undefined

  /** Whether a call would overtake an earlier one that must be done first. */
  const isBehind = ({ item }: Call<In, Out>): boolean =>
    inOrder && [...flights].some(({ keys }) => keys.has(keyOf(item)))

  /**
   * Gives an entry's callers their answer. With the last one of a flight there
   * is room for the next, and that is settled before anybody hears: whoever
   * makes one call after another then never finds the last one in the way.
   */
  const answer = (entry: Entry<In, Out>, tell: (waiter: Waiter<Out>) => void): void => {
    entry.flight.left -= entry.waiters.length
    if (entry.flight.left === 0) {
      flights.delete(entry.flight)
      if (flights.size < atOnce) sendWaiting()
    }
    entry.waiters.forEach(tell)
  }

  /** Never rejects: the outcome goes to the callers of the entry. */
  const settle = async (entry: Entry<In, Out>, run: (item: In) => Promise<Out>): Promise<void> => {
    let value: Out
    try {
      value = await run(entry.item)
    }
    catch (e) {
      answer(entry, waiter => waiter.reject(e))
      return
    }
    answer(entry, waiter => waiter.resolve(value))
  }

  const apart = async (entries: Entry<In, Out>[], run: (item: In) => Promise<Out>): Promise<void> => {
    await mapLimit(entries, limit, entry => settle(entry, run))
  }

  const flush = async (calls: Call<In, Out>[], flight: Flight): Promise<void> => {
    const byKey = new Map<string, Entry<In, Out>>()
    for (const { item, resolve, reject } of calls) {
      const key = keyOf(item)
      const entry = byKey.get(key)
      if (entry == null) {
        byKey.set(key, { item, waiters: [{ resolve, reject }], flight })
        continue
      }
      entry.item = item
      entry.waiters.push({ resolve, reject })
    }

    const kinds = grouped([...byKey.values()], entry => kindOf?.(entry.item))
    await Promise.all(kinds.map(entries => send(entries, true)))
  }

  /** `again`: what a failed batch leaves unanswered may be asked for in another one. */
  const send = async (entries: Entry<In, Out>[], again: boolean): Promise<void> => {
    if (entries.length < 2) {
      await apart(entries, one)
      return
    }

    let answers: Out[]
    try {
      answers = await many(entries.map(entry => entry.item))
    }
    catch (e) {
      const failures = isCloudSyncError(e) ? e.failures : undefined
      const errors = new Map((failures ?? []).map(f => [f.key, f.error]))
      const named = entries.filter(entry => errors.has(keyOf(entry.item)))
      if (named.length > 0) {
        // The batch says which items it failed for, so it is not about the rest.
        for (const entry of named) answer(entry, waiter => waiter.reject(errors.get(keyOf(entry.item))))
        const rest = entries.filter(entry => !errors.has(keyOf(entry.item)))
        if (unnamed == null && again) await send(rest, false)
        else await apart(rest, unnamed ?? one)
        return
      }
      if (isAboutTheCall(e)) {
        for (const entry of entries) answer(entry, waiter => waiter.reject(e))
        return
      }
      // It may be one item the request was refused for, a value that is too
      // large for example. One by one, the others still go through.
      await apart(entries, one)
      return
    }
    entries.forEach((entry, i) => answer(entry, waiter => waiter.resolve(answers[i])))
  }

  const flushGroups = async (
    calls: Call<In, Out>[],
    flight: Flight,
    nameOf: (item: In) => Promise<unknown>
  ): Promise<void> => {
    const names = await Promise.all(calls.map(async (call) => {
      try {
        return await nameOf(call.item)
      }
      catch {
        return call
      }
    }))
    await Promise.all(grouped(calls, (_, i) => names[i]).map(group => flush(group, flight)))
  }

  /** Sends calls out together. */
  const depart = (calls: Call<In, Out>[]): void => {
    const flight = { left: calls.length, keys: new Set(calls.map(({ item }) => keyOf(item))) }
    flights.add(flight)
    void (groupOf == null || calls.length === 1 ? flush(calls, flight) : flushGroups(calls, flight, groupOf))
  }

  const sendWaiting = (): void => {
    clearTimeout(overdue)
    overdue = undefined
    const [behind, free] = split(waiting, isBehind)
    waiting = behind
    if (free.length > 0) depart(free)
    if (behind.length > 0) overdue = setTimeout(sendWaiting, MAX_WAIT_MS)
  }

  const wait = (calls: Call<In, Out>[]): void => {
    const items = hold?.(calls.map(call => call.item))
    waiting.push(...(items == null ? calls : calls.map((call, i) => ({ ...call, item: items[i] }))))
    overdue ??= setTimeout(sendWaiting, MAX_WAIT_MS)
  }

  return (item: In): Promise<Out> => new Promise<Out>((resolve, reject) => {
    if (gathering == null) {
      const mine: Call<In, Out>[] = []
      gathering = mine
      // After the calls that are made in this turn, and before anything else.
      void Promise.resolve().then(() => {
        gathering = null
        const [now, later] = split(mine, call => flights.size < atOnce && !isBehind(call))
        if (later.length > 0) wait(later)
        if (now.length > 0) depart(now)
      })
    }
    gathering.push({ item, resolve, reject })
  })
}

/**
 * What a provider does for its keys: one at a time, and many in one request.
 *
 * `Pin` is how a provider notes the sign-in a call belongs to, where its calls
 * can belong to one. A batch gets the pin of one of its calls.
 */
export interface KeyValueCalls<Pin = undefined> {
  getItem: (key: string, pin?: Pin) => Promise<string | null>
  setItem: (key: string, value: string, pin?: Pin) => Promise<void>
  removeItem: (key: string, pin?: Pin) => Promise<void>
  getItemWithMeta: (key: string, pin?: Pin) => Promise<ItemWithMeta | null>
  multiGet: (keys: string[], pin?: Pin) => Promise<(string | null)[]>
  multiSet: (entries: [string, string][], pin?: Pin) => Promise<void>
  multiRemove: (keys: string[], pin?: Pin) => Promise<void>
  multiGetWithMeta: (keys: string[], pin?: Pin) => Promise<(ItemWithMeta | null)[]>
}

export interface CoalesceKeyValueOptions<Pin> {
  /**
   * Which sign-in a pin stands for. Only calls of the same one share a batch:
   * an app that saves for one user, switches and saves for the next in the same
   * turn must not have the two mixed up.
   */
  signInOf?: (pin: Pin) => Promise<unknown>
  /** See {@link CoalesceOptions.atOnce}. Reads never wait for writes, nor writes for reads. */
  atOnce?: { reads: number; writes: number }
  /** Notes the sign-in of this moment, for calls without a pin that cannot go out at once. */
  hold?: () => Pin
}

interface KeyCall<Pin> {
  key: string
  pin?: Pin
}

interface WriteCall<Pin> extends KeyCall<Pin> {
  value: string
  /** Not told by the value: an app may hand over none by mistake, and that must not delete anything. */
  removes: boolean
}

/** A batch that names the keys it failed for has written, or removed, the others. */
const done = async (): Promise<void> => {}

/**
 * The calls of a provider with those for single keys gathered into its batch
 * calls. See {@link coalesce}.
 *
 * What is done to one key takes effect in the order it was asked for, single
 * calls and batches alike. A batch call goes out at once, unless an earlier
 * write of one of its keys is not done yet. Then it comes after that, and the
 * later writes of its keys come after the batch.
 *
 * None of this waits for ever, since every request of a provider has a time
 * limit of its own.
 */
export function coalesceKeyValue<Pin = undefined>(
  calls: KeyValueCalls<Pin>,
  options: CoalesceKeyValueOptions<Pin> = {}
): KeyValueCalls<Pin> {
  const { signInOf, atOnce, hold } = options
  const keyOf = ({ key }: KeyCall<Pin>): string => key
  const keysOf = (items: KeyCall<Pin>[]): string[] => items.map(keyOf)

  const shared = {
    keyOf,
    groupOf: signInOf == null
      ? undefined
      : async ({ pin }: KeyCall<Pin>): Promise<unknown> => pin == null ? null : await signInOf(pin),
    hold: hold == null
      ? undefined
      : <T extends KeyCall<Pin>>(items: T[]): T[] => {
        if (items.every(({ pin }) => pin != null)) return items
        const pin = hold()
        return items.map(item => ({ ...item, pin: item.pin ?? pin }))
      },
  }

  const getItem = coalesce<KeyCall<Pin>, string | null>({
    ...shared,
    one: ({ key, pin }) => calls.getItem(key, pin),
    many: items => calls.multiGet(keysOf(items), items[0].pin),
    limit: READ_CONCURRENCY,
    atOnce: atOnce?.reads,
  })
  const getItemWithMeta = coalesce<KeyCall<Pin>, ItemWithMeta | null>({
    ...shared,
    one: ({ key, pin }) => calls.getItemWithMeta(key, pin),
    many: items => calls.multiGetWithMeta(keysOf(items), items[0].pin),
    limit: READ_CONCURRENCY,
    atOnce: atOnce?.reads,
  })
  const write = coalesce<WriteCall<Pin>, void>({
    ...shared,
    kindOf: ({ removes }) => removes,
    one: ({ key, value, removes, pin }) => removes ? calls.removeItem(key, pin) : calls.setItem(key, value, pin),
    many: async (items) => {
      const [{ removes, pin }] = items
      if (removes) await calls.multiRemove(keysOf(items), pin)
      else await calls.multiSet(items.map(({ key, value }) => [key, value]), pin)
      return items.map(() => undefined)
    },
    limit: WRITE_CONCURRENCY,
    unnamed: done,
    atOnce: atOnce?.writes,
    inOrder: true,
  })

  /** For each key with a write that is not done yet, the end of the last one. Never rejects. */
  const unfinished = new Map<string, Promise<void>>()
  /** For each key of a batch that is not done yet, what goes out when the last such batch is. */
  const behindBatch = new Map<string, (() => void)[]>()

  /** Runs a write as the last one of its keys. When the caller hears of its end, the next one is not in its way. */
  const asLast = async (keys: string[], run: () => Promise<void>): Promise<void> => {
    let end!: () => void
    const mine = new Promise<void>((resolve) => {
      end = resolve
    })
    for (const key of keys) unfinished.set(key, mine)
    try {
      await run()
    }
    finally {
      for (const key of keys) if (unfinished.get(key) === mine) unfinished.delete(key)
      end()
    }
  }

  const writeOne = (call: WriteCall<Pin>): Promise<void> => asLast([call.key], () => {
    const behind = behindBatch.get(call.key)
    // `write` keeps single calls in order by itself, and lets them share a request.
    if (behind == null) return write(call)
    const noted = { ...call, pin: call.pin ?? hold?.() }
    return new Promise((resolve, reject) => {
      behind.push(() => {
        write(noted).then(resolve, reject)
      })
    })
  })

  const writeMany = (
    keys: string[],
    pin: Pin | undefined,
    send: (pin: Pin | undefined) => Promise<void>
  ): Promise<void> => {
    const ahead = keys.flatMap(key => unfinished.get(key) ?? [])
    const noted = ahead.length === 0 ? pin : pin ?? hold?.()
    const behind: (() => void)[] = []
    for (const key of keys) behindBatch.set(key, behind)
    return asLast(keys, async () => {
      try {
        if (ahead.length > 0) await Promise.all(ahead)
        await send(noted)
      }
      finally {
        for (const key of keys) if (behindBatch.get(key) === behind) behindBatch.delete(key)
        // All in one go: a call that is made after this must not get in between.
        for (const go of behind) go()
      }
    })
  }

  return {
    getItem: (key, pin) => getItem({ key, pin }),
    getItemWithMeta: (key, pin) => getItemWithMeta({ key, pin }),
    setItem: (key, value, pin) => writeOne({ key, value, removes: false, pin }),
    removeItem: (key, pin) => writeOne({ key, value: '', removes: true, pin }),
    multiGet: (keys, pin) => calls.multiGet(keys, pin),
    multiGetWithMeta: (keys, pin) => calls.multiGetWithMeta(keys, pin),
    multiSet: (entries, pin) => writeMany(entries.map(([key]) => key), pin, mine => calls.multiSet(entries, mine)),
    multiRemove: (keys, pin) => writeMany(keys, pin, mine => calls.multiRemove(keys, mine)),
  }
}
