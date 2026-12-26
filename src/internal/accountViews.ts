import type { CloudProvider } from '../types'

/** What a provider does with keys. */
export type KeyValueMethods = Required<Pick<
  CloudProvider,
  | 'getItem' | 'getItemWithMeta' | 'setItem' | 'removeItem' | 'getAllKeys'
  | 'multiGet' | 'multiGetWithMeta' | 'multiSet' | 'multiRemove'
>>

/** The methods whose answer depends on who is signed in. */
export type AccountBound = KeyValueMethods & Required<Pick<CloudProvider, 'getAccountId'>>

/** A provider's methods for one sign-in. */
export interface Binding {
  methods: AccountBound
  /** What tells it from any other. Rejects when nobody was signed in, or that is not sure. */
  signIn: () => Promise<string | number>
  /** Whether anybody was, as far as is known without the network. Never rejects. */
  isSignedIn: () => Promise<boolean>
}

const bindings = new WeakMap<CloudProvider, Binding>()

const BOUND: (keyof AccountBound)[] = [
  'getItem', 'getItemWithMeta', 'setItem', 'removeItem', 'getAllKeys',
  'multiGet', 'multiGetWithMeta', 'multiSet', 'multiRemove', 'getAccountId',
]

/**
 * Adds {@link CloudProvider.forCurrentAccount} to a provider. `bind` makes the
 * methods for the account signed in at this moment, or gives null where the
 * provider needs no such thing.
 *
 * An app may put methods of its own in place of these: one that encrypts, one
 * that logs, a spy in a test. A view made here knows nothing of them, and going
 * through it would pass them over, encryption included. So there is a view of
 * this very provider only, and only with its methods as they were. A wrapper
 * that binds whatever it finds does not find the property: it is not enumerable.
 */
export function withAccountViews(provider: CloudProvider, bind: () => Binding | null): CloudProvider {
  const original = BOUND.map(name => provider[name])
  Object.defineProperty(provider, 'forCurrentAccount', {
    configurable: true,
    enumerable: false,
    writable: true,
    value(this: CloudProvider | undefined): CloudProvider {
      const asked = this ?? provider
      if (asked !== provider || BOUND.some((name, i) => provider[name] !== original[i])) return asked
      const bound = bind()
      if (bound == null) return provider
      const view = { ...provider, ...bound.methods }
      bindings.set(view, bound)
      return view
    },
  })
  return provider
}

/**
 * Whether two views were made in one sign-in, by the same user that is. Not
 * known, and undefined, for a view that comes from elsewhere. Those of two
 * sign-ins can be of the same user all the same.
 */
export async function areOfOneSignIn(a: CloudProvider, b: CloudProvider): Promise<boolean | undefined> {
  const [first, second] = [bindings.get(a), bindings.get(b)]
  if (first == null || second == null) return undefined
  try {
    return await first.signIn() === await second.signIn()
  }
  catch {
    return false
  }
}

/**
 * Whether nobody was signed in when a view was made. It was given its token
 * then, so this asks no one. Not known, and false, for one that comes from
 * elsewhere.
 */
export async function isNobodys(view: CloudProvider): Promise<boolean> {
  return await bindings.get(view)?.isSignedIn() === false
}
