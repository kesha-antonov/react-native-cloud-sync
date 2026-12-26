import { cancelled } from '../errors'
import type { CloudStore } from '../store'
import type { AccountChangeEvent, ProviderName, Unsubscribe } from '../types'

/**
 * Who uses a store, one after the other, as the hooks have to know it. What a
 * hook has read for one user must not be shown to the next, nor written for
 * them. Such a write can come late, by a timer that nobody has stopped, when its
 * component is gone and hears of nothing any more. So the store is asked who is
 * there, not the component.
 */
export interface StoreUser {
  /** The accounts this user has been seen with. */
  readonly accounts: Map<ProviderName, string>
  /** Whether the store has noticed somebody else since. */
  readonly isGone: () => boolean
  /** Makes a write of the store for this user, see {@link assertPresent}. */
  readonly write: (call: () => Promise<void>) => Promise<void>
}

/**
 * Refuses a write made with what a previous user's screen showed: by a timer
 * that was set for them, say. The store would take it for the next one's.
 */
export function assertPresent(user: StoreUser): void {
  if (user.isGone()) throw cancelled(undefined, 'A different account signed in after this was rendered.')
}

export interface StoreUsers {
  readonly present: () => StoreUser
  /** Somebody else is there now, or may be. Takes those of the accounts that are known by then. */
  readonly next: (accounts?: ReadonlyMap<ProviderName, string>) => void
  /** Who a write is being made for at this very moment, if anybody has said so. */
  readonly caller: () => StoreUser | undefined
}

export function createStoreUsers(): StoreUsers {
  let caller: StoreUser | undefined
  const userWith = (accounts: ReadonlyMap<ProviderName, string>): StoreUser => {
    const user: StoreUser = {
      accounts: new Map(accounts),
      isGone: () => user !== present,
      write: (call) => {
        assertPresent(user)
        caller = user
        try {
          return call()
        }
        finally {
          caller = undefined
        }
      },
    }
    return user
  }
  let present = userWith(new Map())
  return {
    present: () => present,
    next: (accounts = new Map()) => {
      present = userWith(accounts)
    },
    caller: () => caller,
  }
}

/**
 * Where a store keeps its {@link StoreUsers.present}. Not part of its type: it
 * is between the store and the hooks. They come from two entry points, and in
 * some apps from two copies of this module, so the symbol is a registered one.
 * A copy of the store made with `{ ...store }` has it too.
 */
export const PRESENT_USER: unique symbol = Symbol.for('react-native-cloud-sync.presentUser')

export type WithUsers = CloudStore & { [PRESENT_USER]?: StoreUsers['present'] }

/** The users of stores that are not ours: a mock, or an object of the app around one. Told apart by the events only. */
const others = new WeakMap<CloudStore, { users: StoreUsers; last?: AccountChangeEvent }>()

function otherStore(store: CloudStore): { users: StoreUsers; last?: AccountChangeEvent } {
  let other = others.get(store)
  if (other == null) others.set(store, other = { users: createStoreUsers() })
  return other
}

/** Who uses the store now, as far as it knows. The same object as long as that is the same user. */
export function presentUser(store: WithUsers): StoreUser {
  return store[PRESENT_USER]?.() ?? otherStore(store).users.present()
}

/** Calls the listener when somebody else has turned up. */
export function onNextUser(store: WithUsers, listener: () => void): Unsubscribe {
  return store.onAccountChange((e) => {
    if (!e.identityChanged) return
    if (store[PRESENT_USER] == null) {
      const other = otherStore(store)
      // Every hook hears of it, and it is one user more only.
      if (other.last !== e) other.users.next()
      other.last = e
    }
    listener()
  })
}
