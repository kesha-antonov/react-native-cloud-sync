import type { CloudSyncError } from '../errors'
import { createCloudKitProvider } from '../providers/cloudKit'
import { createGoogleDriveProvider } from '../providers/googleDrive'
import { resolveByModifiedAt } from '../resolvers'
import { createCloudStore, type CloudStore } from '../store'
import type { CloudProvider, OutboxEntry } from '../types'
import { disk, fakeCloudKits, fakeDrives, fakeSystem, onOwnClock, randomFrom, wait } from './fakes'

/**
 * An app in the hands of one person, or of two who take turns, each with an
 * account of their own at every service. They sign in and out there, get new
 * tokens, are offline, run out of space and start the app again, in any order,
 * and also while a call is running. All that the store hears of is accounts,
 * and only what the services tell.
 *
 * Nobody may see, get or lose anything because of the other one, nor lose what
 * they have saved last. And once everything works again they find that, and
 * nothing is left in the queue.
 *
 * Every game is played from a seed and is the same each time. `GAMES=2000 yarn
 * jest people` plays more of them, from number `FROM` on.
 */
const GAMES = Number(process.env.GAMES ?? 25)
const FROM = Number(process.env.FROM ?? 1)

onOwnClock()

type Person = 'alice' | 'bob'
/** `dropbox` is a provider of the app's own, which tells that somebody else is there, but cannot name anybody. */
type Service = 'googleDrive' | 'cloudKit' | 'icloudKV' | 'dropbox'

const KEYS = ['a', 'b', 'c', 'd']
/** Then the tokens expire. */
const HOUR = 3_600_000
const SETUPS: Service[][] = [
  ['googleDrive', 'cloudKit'], ['cloudKit', 'googleDrive'], ['icloudKV', 'googleDrive'], ['googleDrive', 'icloudKV'],
  ['cloudKit', 'icloudKV'], ['icloudKV', 'cloudKit', 'googleDrive'],
  ['dropbox', 'googleDrive'], ['cloudKit', 'dropbox'], ['dropbox', 'cloudKit', 'googleDrive'],
]

/** The number of the step in which a value was saved. */
const numberOf = (value: unknown): number => Number(/ (\d+)/.exec(String(value))?.[1] ?? NaN)

/** Uses the app at random, and returns what is wrong with what it did, followed by what was done. */
async function play(seed: number, people: Person[]): Promise<string[]> {
  const random = randomFrom(seed)
  const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]
  const services = pick(SETUPS)
  const writeMode = pick(['failover', 'mirror'] as const)
  const resolve = random() < 0.4 ? resolveByModifiedAt() : undefined
  const tiering = random() < 0.5 ? 'off' : { kvMaxBytes: 20, recordMaxBytes: 60 }
  /** Whether the app says whose the tokens are. If not, Drive and CloudKit are asked. */
  const isNamed = random() < 0.5
  /** Whether it takes the app a while to find a token, or a name. */
  const isSlow = random() < 0.5
  /** It has nothing to name them with, or always says that it cannot tell. */
  const namesNobody = random() < 0.5 ? undefined : () => Promise.resolve(null)
  const log: string[] = []
  const wrong: string[] = []

  const owners: Record<string, Person> = {}
  const tokens: Partial<Record<Service, string | null>> = {}
  const servers = {
    googleDrive: fakeDrives(owners), cloudKit: fakeCloudKits(owners), icloudKV: fakeSystem('icloudKV'),
    dropbox: fakeSystem('dropbox'),
  }
  const outboxStorage = disk()
  let step = 0

  const signIn = (service: Service, person: Person | null): void => {
    step += 1
    const token = `${person} ${step}`
    if (person != null) owners[token] = person
    tokens[service] = person == null ? null : token
    if (service === 'icloudKV' || service === 'dropbox') servers[service].signIn(person)
  }

  /** What each of them may find for a key. That is more than one thing after a write that has failed. */
  const possible = new Map<string, Set<string | null>>()
  /** Everything they have ever asked for. */
  const history = new Map<string, Set<string | null>>()
  /** The step of the last write each has made to a key. */
  const written = new Map<string, number>()
  /** The queued writes, and whose each is. */
  const queued = new Map<string, { entry: OutboxEntry; writer: Person }>()
  let person = people[0]
  /** Who has made the last call. The other one may be there before it is over. */
  let caller = person

  const wrote = (key: string, value: string | null, isDone: boolean): void => {
    const id = `${caller} ${key}`
    history.set(id, (history.get(id) ?? new Set([null])).add(value))
    const known = possible.get(id) ?? new Set([null])
    // Without a resolver the first copy found counts, and one that was signed out has an older one.
    if (isDone && (value == null || resolve != null)) known.clear()
    else if (isDone) known.delete(null)
    possible.set(id, known.add(value))
    // A service that has refused to remove it can have an older copy than the others had.
    if (lost.has(id) || (value == null && !isDone)) lose(caller, key)
  }

  /** What was lost during the last call, which may be what it has written. */
  const lost = new Set<string>()
  /** The app is told that a write is lost, or it is one of those of which it cannot be. An older copy may be back. */
  const lose = (p: Person, key: string): void => {
    const id = `${p} ${key}`
    possible.set(id, new Set(history.get(id) ?? [null]))
    lost.add(id)
  }

  const idOf = (e: OutboxEntry): string => `${e.provider} ${e.key} ${e.enqueuedAt}`
  /** Follows the queue, which has room for one write to a key at each service. */
  const follow = (): void => {
    const now = new Map(store.pendingWrites().map(entry => [idOf(entry), entry]))
    for (const [id, { entry, writer }] of queued) {
      if (now.has(id)) continue
      queued.delete(id)
      // Only others could say whose it was, and they could not yet.
      const isGuess = entry.accountId !== writer && (entry.accountId != null || entry.sessionOnly === true)
      if (isGuess && entry.value == null && (writer !== caller || writer !== person)) lose(writer, entry.key)
    }
    for (const [id, entry] of now) queued.set(id, { entry, writer: queued.get(id)?.writer ?? caller })
    log.push(`      queue ${[...now.values()].map(e => `${e.provider} ${e.key}=${e.value} of ${e.accountId}`).join('; ')}`)
  }

  /** How often the other one had come when the app was asked what it has not answered yet. */
  const unanswered = new Set<{ turn: number }>()
  let turn = 0

  const open = (): CloudStore => {
    const said = <T>(answer: T): T | Promise<T> => {
      if (!isSlow) return answer
      const question = { turn }
      unanswered.add(question)
      return wait(2).then(() => {
        unanswered.delete(question)
        return answer
      })
    }
    const who = (service: Service) =>
      (isNamed ? { getAccountId: () => said(owners[tokens[service] ?? ''] ?? null) } : {})
    const providers: Record<Service, () => CloudProvider> = {
      googleDrive: () => createGoogleDriveProvider({
        getAccessToken: () => said(tokens.googleDrive ?? null), fetchImpl: servers.googleDrive.fetchImpl,
        ...who('googleDrive'),
      }),
      cloudKit: () => createCloudKitProvider({
        containerIdentifier: 'iCloud.test', apiToken: 'api', environment: 'development',
        getAuthToken: () => said(tokens.cloudKit ?? null), fetchImpl: servers.cloudKit.fetchImpl, ...who('cloudKit'),
      }),
      icloudKV: servers.icloudKV.connect,
      dropbox: () => ({ ...servers.dropbox.connect(), getAccountId: namesNobody }),
    }
    const store = createCloudStore({
      providers: services, writeMode, resolve, tiering, outboxStorage,
      onDropped: ({ entry: { key, value, provider, accountId }, reason }) => {
        log.push(`      dropped ${provider} ${key}=${value} of ${accountId}: ${reason}`)
        for (const p of people) if (accountId == null || accountId === p) lose(p, key)
      },
    })
    for (const service of services) store.registerProvider(providers[service]())
    return store
  }
  let store = open()

  const copies = (): [Person, string, Record<string, unknown>][] =>
    services.flatMap(service => people.map((p): [Person, string, Record<string, unknown>] =>
      [p, service, servers[service].valuesOf(p)]))
  let before = copies()
  /** Looks for what the step has done to anybody's copies that it must not. */
  const look = (): void => {
    const now = copies()
    now.forEach(([owner, service, values], i) => {
      const old = before[i][2]
      for (const [key, value] of Object.entries(values))
        if (value !== old[key] && !String(value).startsWith(owner))
          wrong.push(`${service} of ${owner} got ${key}=${String(value)}`)
        else if (numberOf(value) < numberOf(old[key]))
          wrong.push(`${service} of ${owner} went back to ${key}=${String(value)} from ${String(old[key])}`)
      for (const [key, value] of Object.entries(old))
        if (!(key in values) && !(numberOf(value) < (written.get(`${owner} ${key}`) ?? 0)))
          wrong.push(`${service} of ${owner} lost ${key}=${String(value)}`)
    })
    before = now
  }

  /** What happens around the app, before a call or while one is running. */
  const events = {
    /** The other one is there, or there is another token for the same one. */
    change: () => {
      if (people.length === 1) {
        const service = pick(services)
        if (tokens[service] != null) signIn(service, person)
      }
      else {
        // An answer that is under way since before the last change would be taken for one about the time in between.
        if ([...unanswered].some(question => question.turn < turn)) return
        turn += 1
        person = person === 'alice' ? 'bob' : 'alice'
        const last = pick(services)
        for (const service of services) signIn(service, service === last || random() < 0.6 ? person : null)
      }
      log.push(`  ${person} is here: ${JSON.stringify(tokens)}`)
    },
    signInOrOut: () => {
      const service = pick(services)
      signIn(service, tokens[service] == null ? person : null)
      log.push(`  ${person} signs ${tokens[service] == null ? 'out of' : 'in to'} ${service}`)
    },
    network: () => {
      const service = pick(services)
      const { state } = servers[service]
      state.offline = !state.offline
      log.push(`  ${service} is ${state.offline ? 'offline' : 'online'}`)
    },
    space: () => {
      const service = pick(services)
      const { state } = servers[service]
      state.full = !state.full
      log.push(`  ${service} is ${state.full ? 'full' : 'no longer full'}`)
    },
  }

  /** What is to happen while a call is running, and with how many more requests. */
  let next: { event: () => void; requests: number } | null = null
  for (const service of ['googleDrive', 'cloudKit'] as const)
    servers[service].state.before = () => {
      if (next == null) return
      next.requests -= 1
      if (next.requests > 0) return
      const { event } = next
      next = null
      event()
    }

  /** What the store is asked for, and what that makes of the keys. */
  const use = async (): Promise<void> => {
    caller = person
    const what = pick([
      'save', 'save', 'save', 'saveMany', 'remove', 'remove', 'removeMany', 'clear', 'read', 'readAll', 'flush',
    ] as const)
    // A service that may not be needed is asked whose the call is once that gets there. It can be the other one's then.
    const isAskedLate = what === 'read' ? resolve == null : what.startsWith('save') && writeMode === 'failover'
    if (random() < 0.4) {
      const { change, signInOrOut, network, space } = events
      const event = pick([...(isAskedLate ? [] : [change, change, change]), signInOrOut, network, space])
      next = { event, requests: 1 + Math.floor(random() * 5) }
    }
    const key = pick(KEYS)
    const both = [...new Set(['a', key])]
    const value = `${caller} ${step}${tiering !== 'off' && random() < 0.4 ? ` ${'x'.repeat(pick([20, 70]))}` : ''}`
    const uses = {
      save: { keys: [key], run: () => store.setItem(key, value) },
      saveMany: { keys: both, run: () => store.multiSet(both.map(k => [k, value])) },
      remove: { keys: [key], run: () => store.removeItem(key) },
      removeMany: { keys: both, run: () => store.multiRemove(both) },
      clear: { keys: KEYS, run: () => store.clear() },
      read: { keys: [], run: () => store.getItem(key) },
      readAll: { keys: [], run: () => store.getAllItems() },
      flush: { keys: [], run: () => store.flushOutbox().then(() => undefined) },
    }
    const { keys, run } = uses[what]
    log.push(`  ${caller}: ${what} ${what.startsWith('save') ? `${keys.join()}=${value}` : key}`)
    for (const k of keys) written.set(`${caller} ${k}`, step)
    const isSave = what === 'save' || what === 'saveMany'
    lost.clear()
    const isSomeoneOut = (): boolean => services.some(service => tokens[service] == null)
    const wasSomeoneOut = isSomeoneOut()
    try {
      const answer = JSON.stringify(await run()) ?? 'done'
      log.push(`    ${answer}`)
      if (people.some(p => p !== caller && answer.includes(p))) wrong.push(`${caller} was shown ${answer}`)
      // What only a service has that is signed out is in no listing, and stays.
      const done = what === 'clear' ? (JSON.parse(answer) as { removed: string[] }).removed : keys
      for (const k of done) wrote(k, isSave ? value : null, true)
      // Whose a removal is that waits for somebody to sign in cannot be told everywhere, and the key is back then.
      if (services.includes('dropbox') && !isSave && (wasSomeoneOut || isSomeoneOut()))
        for (const k of done) lose(caller, k)
    }
    catch (e) {
      const { code } = e as CloudSyncError
      log.push(`    ${code}`)
      for (const k of keys) wrote(k, isSave ? value : null, false)
    }
    next = null
  }

  /** Everybody signs in everywhere first, or else only the first one does. */
  const known = random() < 0.5 ? people : people.slice(0, 1)
  for (const p of [...known].reverse()) {
    person = caller = p
    for (const service of services) signIn(service, p)
    await store.multiSet(['a', 'b', 'c'].map(key => [key, `${p} ${step}`]))
    for (const key of ['a', 'b', 'c']) {
      written.set(`${p} ${key}`, step)
      wrote(key, `${p} ${step}`, true)
    }
    await store.getAllItems()
    await wait(20)
  }
  look()
  log.push(`${services.join()} ${writeMode}${resolve ? ', resolver' : ''}${tiering === 'off' ? '' : ', tiering'}`
    + `${isNamed ? ', named' : ''}${isSlow ? ', slow' : ''}, ${known.length} known`)

  for (let i = 0; i < 22 && wrong.length === 0; i += 1) {
    step += 1
    const dice = random()
    if (dice < 0.12) {
      events.change()
    }
    else if (dice < 0.22) {
      events.signInOrOut()
    }
    else if (dice < 0.3) {
      events.network()
    }
    else if (dice < 0.34) {
      events.space()
    }
    else if (dice < 0.4) {
      // Whose the writes are that wait without a name is only known while the app runs.
      const accounts = JSON.parse(outboxStorage.getString('rncs.accounts.v1') ?? '{}') as Record<string, string>
      const isOpen = services.some(s => tokens[s] != null && accounts[s] !== person)
        || store.pendingWrites().some(e => e.accountId !== queued.get(idOf(e))?.writer)
      if (people.length > 1 && isOpen) continue
      for (const { entry, writer } of queued.values()) if (entry.sessionOnly === true) lose(writer, entry.key)
      store.dispose()
      await wait(20)
      store = open()
      log.push('  the app starts again')
      // Somebody else who is there by the next time could not be told from who is there now.
      if (services.includes('dropbox')) await store.getAllKeys().catch(() => [])
    }
    else if (dice < 0.47) {
      // With two people nobody could tell any more whose the writes are that wait without a name.
      const ms = pick([1, 300, 6_000, 400_000, ...(people.length === 1 ? [HOUR] : [])])
      await wait(ms)
      if (ms === HOUR) {
        for (const token of Object.keys(owners)) delete owners[token]
        for (const service of services) if (tokens[service] != null) signIn(service, person)
      }
      log.push(`  ${ms} ms go by`)
    }
    else {
      await use()
      if (random() < 0.7) await wait(20)
    }
    look()
    follow()
  }

  // All is well again, and everybody comes back once.
  for (const p of wrong.length > 0 ? [] : [person, ...people.filter(other => other !== person)]) {
    person = caller = p
    for (const service of services) {
      servers[service].state.offline = servers[service].state.full = false
      if (owners[tokens[service] ?? ''] !== p) signIn(service, p)
    }
    log.push(`  all is well, and ${p} is here`)
    for (let i = 0; i < 8; i += 1) {
      await wait(600_000)
      await store.flushOutbox()
      look()
      follow()
    }
    for (const key of KEYS) {
      const value = await store.getItem(key)
      const expected = possible.get(`${p} ${key}`)
      const isRight = value == null || value.startsWith(p)
      if (!isRight || (known.includes(p) && expected != null && !expected.has(value)))
        wrong.push(`in the end ${p} finds ${key}=${value}, not ${[...expected ?? []].join(' or ')}`)
    }
  }
  if (wrong.length === 0 && store.pendingWrites().length > 0)
    wrong.push(`still queued: ${JSON.stringify(store.pendingWrites())}`)
  log.push(...copies().map(([p, service, values]) => `  ${service} of ${p}: ${JSON.stringify(values)}`))
  store.dispose()
  await wait(20)
  return wrong.length > 0 ? [...wrong, ...log] : []
}

it.each<[string, Person[]]>([
  ['that one person uses', ['alice']],
  ['that two people take turns with', ['alice', 'bob']],
])('an app %s', async (_, people) => {
  for (let seed = FROM; seed < FROM + GAMES; seed += 1)
    expect([`game ${seed}`, ...await play(seed, people)]).toEqual([`game ${seed}`])
}, 60_000 + GAMES * 200)
