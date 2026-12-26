import { batchError, CloudSyncError, ErrorCode } from '../errors'
import { createMemoryProvider, type MemoryProvider } from '../providers/memory'
import { resolveByTimestamp } from '../resolvers'
import { createCloudStore, type CloudStore } from '../store'
import type { CloudProvider, CloudStoreOptions } from '../types'
import { onOwnClock, randomFrom, wait } from './fakes'

/**
 * A store used at random over providers that are slow, fail, lose answers, run
 * full and sign out, by an app that does not wait for one call before it makes
 * the next, and that is killed and started again now and then. With tiering,
 * some of the values are too large for the first provider. Some starts find the
 * phone locked, and cannot read for a while what is still queued.
 *
 * Two things have to hold. Once a write has resolved, no read made after it
 * gives anything older. And when all is quiet and the queue is empty, what was
 * asked for last is what is stored. Of a write that has failed, or was under
 * way when the app was killed, either may be true. A migration changes nothing
 * of that, and what it says it has copied is there in the end.
 *
 * Every game is played from a seed and is the same each time. `GAMES=2000 yarn
 * jest store-model` plays more of them.
 */
const GAMES = Number(process.env.GAMES ?? 20)

onOwnClock()

const KEYS = ['a', 'b', 'c', 'd']

interface World {
  random: () => number
  /** How likely a request fails: before it has done anything, or after, when only the answer is lost. */
  trouble: number
  /**
   * The same for reads. Where only one provider has everything, one that cannot
   * be read is passed over for another, which may have an older copy or none.
   */
  readTrouble: number
  /** Which start of the app this is. */
  run: number
  /** The providers that have no room for another value. */
  full: Set<string>
  /** Whether the queue on the disk cannot be read for now. */
  isLocked: boolean
}

const offline = (): CloudSyncError => new CloudSyncError(ErrorCode.NETWORK_UNAVAILABLE, 'offline')

/** The provider as the store gets to see it, over a bad connection and until the app is killed. */
function overBadNetwork(p: MemoryProvider, world: World): CloudProvider {
  const { random, run } = world
  const latency = async (): Promise<void> => {
    await wait(1 + Math.floor(random() * 40))
    if (run !== world.run) await new Promise(() => undefined)
  }
  const send = async <T>(fn: () => Promise<T>, trouble = world.trouble): Promise<T> => {
    await latency()
    if (random() < trouble) throw offline()
    const result = await fn()
    await latency()
    if (random() < trouble) throw offline()
    return result
  }
  const ask = <T>(fn: () => Promise<T>): Promise<T> => send(fn, world.readTrouble)
  const save = async (key: string, value: string): Promise<void> => {
    if (world.full.has(p.name)) throw new CloudSyncError(ErrorCode.QUOTA_EXCEEDED, 'full')
    await p.setItem(key, value)
  }
  /** A batch in which some of the keys can fail. */
  const sendEach = async (keys: string[], fn: (key: string) => Promise<void>): Promise<void> => {
    await send(async () => {
      const failures: { key: string; error: CloudSyncError }[] = []
      for (const key of keys)
        await (random() < world.trouble ? Promise.reject(offline()) : fn(key))
          .catch((error: CloudSyncError) => failures.push({ key, error }))

      if (failures.length > 0) throw batchError(failures)
    })
  }
  return {
    ...p,
    isAvailable: () => latency().then(() => p.isAvailable()),
    getItem: key => ask(() => p.getItem(key)),
    getItemWithMeta: key => ask(() => p.getItemWithMeta!(key)),
    multiGet: keys => ask(() => p.multiGet!(keys)),
    multiGetWithMeta: keys => ask(() => p.multiGetWithMeta!(keys)),
    getAllKeys: () => ask(() => p.getAllKeys()),
    setItem: (key, value) => send(() => save(key, value)),
    removeItem: key => send(() => p.removeItem(key)),
    multiSet: (entries) => {
      const values = new Map(entries)
      return sendEach([...values.keys()], key => save(key, values.get(key)!))
    },
    multiRemove: keys => sendEach(keys, key => p.removeItem(key)),
  }
}

/** Uses the store at random, and returns what is wrong with what it did. */
async function play(seed: number, options: Partial<CloudStoreOptions>): Promise<string[]> {
  const random = randomFrom(seed)
  const pick = <T>(from: T[]): T => from[Math.floor(random() * from.length)]
  const isMirror = options.writeMode === 'mirror'
  const resolves = options.resolve != null
  const trouble = pick([0, 0.1, 0.4])
  /** What else goes wrong in this game. Only a resolver finds what was written while a provider was signed out. */
  const event = pick(isMirror && resolves ? ['none', 'full', 'signed out'] : ['none', 'full'])
  const readTrouble = isMirror && event === 'none' && options.tiering == null ? trouble : 0
  const world: World = { random, trouble, readTrouble, run: 0, full: new Set(), isLocked: false }
  const [small, large] = ['icloudKV', 'cloudKit']
  const providers = [small, large].map(name => createMemoryProvider({ name, accountId: 'alice' }))
  const disk = new Map<string, string>()
  /** Of an app that has been killed nothing is written any more, and nobody hears what became of its calls. */
  const isKilled = (run: number): boolean => run !== world.run
  const open = (): CloudStore => {
    const { run } = world
    const store = createCloudStore({
      providers: providers.map(p => p.name),
      tiering: 'off',
      outboxStorage: {
        getString: (k) => {
          if (world.isLocked) throw new Error('locked')
          return disk.get(k)
        },
        set: (k, v) => {
          if (!isKilled(run)) disk.set(k, v)
        },
      },
      onDropped: ({ entry: { key, value, provider } }) => {
        // Where no other one has it to keep, or is still to get it, it is lost, and the app is told so.
        const queued = store.pendingWrites().filter(e => e.key === key)
        const isRemoved = (name: string): boolean => queued.some(e => e.provider === name && e.value == null)
        if (providers.some(p => p.name !== provider && p.dump()[key] === value && !isRemoved(p.name))) return
        if (queued.some(e => e.value === value)) return
        log.push(`lost ${key}=${value}`)
        done.set(key, 0)
        losses += 1
      },
      ...options,
    })
    for (const p of providers) store.registerProvider(overBadNetwork(p, world))
    return store
  }
  const wrong: string[] = []
  const log: string[] = []
  /** What has been asked for each key, in order. The first state is an empty one. */
  const asked = new Map<string, (string | null)[]>(KEYS.map(key => [key, [null]]))
  /** Which of those have been told done, as an index. */
  const done = new Map<string, number>(KEYS.map(key => [key, 0]))
  let version = 0
  let losses = 0
  /** Whether the queue could not be read when the app was started, nor at any call since. */
  let isBlind = false
  let store = open()

  /** What a key can be, once the write with the given number is done. */
  const statesOf = (key: string, from: number): (string | null)[] => {
    const states = asked.get(key)!
    // A removal reaches the providers one by one, and none of the others if the
    // app is killed meanwhile. Where they do not all have the same, a resolver
    // can come to an older copy until it is through.
    const isBeingRemoved = states.includes(null, from + 1)
    const canDiffer = resolves && (!isMirror || event !== 'none')
    return canDiffer && isBeingRemoved ? states : states.slice(from)
  }

  const write = async (what: 'set' | 'remove' | 'clear', keys: string[]): Promise<void> => {
    version += 1
    const isLarge = what === 'set' && options.tiering != null && random() < 0.4
    const pad = isLarge ? { pad: 'x'.repeat(50) } : {}
    const value = what === 'set' ? JSON.stringify({ updatedAt: version, ...pad }) : null
    const states = keys.map((key) => {
      asked.get(key)!.push(value)
      return asked.get(key)!.length - 1
    })
    const call = `${what} ${keys.join()} ${version}${isLarge ? ' (large)' : ''}`
    log.push(call)
    const { run } = world
    try {
      if (what === 'clear') await store.clear()
      else await (keys.length === 1
        ? value == null ? store.removeItem(keys[0]) : store.setItem(keys[0], value)
        : value == null ? store.multiRemove(keys) : store.multiSet(keys.map(key => [key, value])))
    }
    catch (e) {
      if (isKilled(run)) return
      const { code } = e as CloudSyncError
      log.push(`failed ${call}: ${code}`)
      const why = event === 'full' ? ErrorCode.QUOTA_EXCEEDED : ErrorCode.NOT_SIGNED_IN
      // What cannot be listed cannot be cleared.
      const isUnlisted = what === 'clear' && readTrouble > 0 && code === ErrorCode.NETWORK_UNAVAILABLE
      if (!isUnlisted && (event === 'none' || code !== why)) wrong.push(`${call} failed with ${code}`)
      return
    }
    if (isKilled(run)) return
    log.push(`done ${call}`)
    // What only a provider has that is signed out is in no listing, and stays.
    if (what === 'clear' && event === 'signed out') return
    keys.forEach((key, i) => done.set(key, Math.max(done.get(key)!, states[i])))
  }

  const read = async (keys: string[], how = pick(['one', 'many', 'all', 'names'])): Promise<void> => {
    const from = keys.map(key => done.get(key)!)
    const before = losses
    const { isLocked } = world
    log.push(`read ${how} ${keys.join()}`)
    let found: (string | null | undefined)[]
    try {
      if (how === 'one') {
        found = await Promise.all(keys.map(key => store.getItem(key)))
      }
      else if (how === 'many') {
        found = (await store.multiGet(keys)).map(([, value]) => value)
      }
      else if (how === 'all') {
        const all = await store.getAllItems()
        found = keys.map(key => all[key] ?? null)
      }
      else {
        const names = await store.getAllKeys()
        // Which value it is, a listing does not tell.
        found = keys.map(key => (names.includes(key) ? undefined : null))
      }
    }
    catch {
      return
    }
    // What waits in a queue nobody can read, it cannot know of.
    if (losses > before || isLocked) return
    keys.forEach((key, i) => {
      const possible = statesOf(key, from[i])
      const isRight = found[i] === undefined ? possible.some(v => v != null) : possible.includes(found[i])
      if (!isRight) wrong.push(`${how} ${key}: ${found[i] ?? 'nothing'} instead of ${possible.join(' or ')}`)
    })
    log.push(`read ${keys.map((key, i) => `${key}=${found[i] ?? '-'}`).join()}`)
  }

  /** How much had been asked for a key when it was copied to the second provider. */
  const migrated = new Map<string, number>()

  const migrate = async (): Promise<void> => {
    const before = KEYS.map((key): [string, number] => [key, asked.get(key)!.length])
    log.push('migrate')
    const { run, isLocked } = world
    try {
      const { copied } = await store.migrate({ from: small, to: large })
      if (isKilled(run)) return
      for (const [key, count] of before) if (copied.includes(key)) migrated.set(key, count)
      log.push(`migrated ${copied.join()}`)
    }
    catch (e) {
      const { code } = e as CloudSyncError
      if (readTrouble === 0 && !isLocked && !isKilled(run)) wrong.push(`migrate failed with ${code}`)
    }
  }

  let running: Promise<unknown>[] = []
  for (let step = 0; step < 40; step += 1) {
    const keys = random() < 0.6 ? [pick(KEYS)] : KEYS.filter(() => random() < 0.6)
    const what = random()
    if (keys.length === 0 || what < 0.1) running.push(store.flushOutbox())
    else if (what < 0.5) running.push(write('set', keys))
    else if (what < 0.62) running.push(write('remove', keys))
    else if (what < 0.65) running.push(write('clear', KEYS))
    else if (what < 0.68 && !resolves) running.push(migrate())
    else running.push(read(keys))
    isBlind &&= world.isLocked

    if (world.isLocked && random() < 0.2) {
      log.push('unlocked')
      world.isLocked = false
    }
    if (event === 'full' && random() < 0.15) {
      const { name } = pick(providers)
      if (!world.full.delete(name)) world.full.add(name)
      log.push(`full: ${[...world.full].join()}`)
    }
    if (event === 'signed out' && random() < 0.15) {
      const isIn = random() < 0.5
      providers[seed % 2].setAvailable(isIn)
      log.push(`${providers[seed % 2].name} ${isIn ? 'signed in' : 'signed out'}`)
    }

    if (random() < 0.5) await wait(Math.floor(random() * 60))
    if (random() < 0.15) await Promise.all(running)
    if (random() < 0.05) {
      log.push('killed')
      // What it has queued was in memory only.
      if (isBlind) for (const key of KEYS) done.set(key, 0)
      world.run += 1
      running = []
      world.isLocked = isBlind = random() < 0.3
      if (isBlind) log.push('locked')
      store = open()
    }
  }
  await Promise.all(running)

  // All is well again, for good.
  world.trouble = world.readTrouble = 0
  world.isLocked = false
  world.full.clear()
  for (const p of providers) p.setAvailable(true)
  for (let i = 0; i < 40 && store.pendingWrites().length > 0; i += 1) {
    await store.flushOutbox()
    await wait(60_000)
  }
  await read(KEYS, 'many')
  await wait(1000)
  if (store.pendingWrites().length > 0) wrong.push(`still queued: ${JSON.stringify(store.pendingWrites())}`)

  for (const key of KEYS) {
    const possible = statesOf(key, done.get(key)!)
    const copies = providers.map(p => p.dump()[key] ?? null)
    const value = await store.getItem(key)
    if (!possible.includes(value)) wrong.push(`in the end ${key} reads ${value}, not ${possible.join(' or ')}`)
    // One that was full misses what it did not take, or has an older copy that a resolver sees through.
    const isRight = (copy: string | null, i: number): boolean =>
      copy === possible[0]
      || (event === 'full' && (copy == null || resolves))
      || (copy == null && providers[i].name === small && possible[0]!.includes('pad'))
    if (isMirror && possible.length === 1 && !copies.every(isRight))
      wrong.push(`in the end ${key} is stored as ${copies.join(' and ')}, not ${possible[0]}`)
    if (migrated.get(key) === asked.get(key)!.length && copies[1] !== value)
      wrong.push(`in the end the copy of ${key} is ${copies[1]}, not ${value}`)
  }
  store.dispose()
  return wrong.length > 0 ? [...wrong, ...log] : []
}

it.each<[string, Partial<CloudStoreOptions>]>([
  ['failover', {}],
  ['mirror', { writeMode: 'mirror' }],
  ['mirror with a resolver', { writeMode: 'mirror', resolve: resolveByTimestamp() }],
  ['failover with a resolver', { resolve: resolveByTimestamp() }],
  ['failover with tiering', { tiering: { kvMaxBytes: 40, recordMaxBytes: 200 } }],
  ['mirror with tiering', { writeMode: 'mirror', tiering: { kvMaxBytes: 40, recordMaxBytes: 200 } }],
  ['mirror with a slow codec', {
    writeMode: 'mirror', codec: { encode: v => wait(7).then(() => v), decode: v => wait(3).then(() => v) },
  }],
])('a store used at random: %s', async (_, options) => {
  for (let seed = 1; seed <= GAMES; seed += 1)
    expect([`game ${seed}`, ...await play(seed, options)]).toEqual([`game ${seed}`])
}, 60_000 + GAMES * 100)
