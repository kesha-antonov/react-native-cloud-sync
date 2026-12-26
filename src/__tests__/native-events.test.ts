import { ErrorCode } from '../errors'
import { __resetNativeModuleCache } from '../internal/nativeModule'
import { assets } from '../providers/cloudKit'
import { icloudKV } from '../providers/icloudKV'
import { each, native } from './fakes'

/** Events of the native module, which the two architectures of React Native each send in their own way. */

type Fire = (name: string, payload: unknown) => void
type Listener = (e: unknown) => void

const change = (key: string) => ({ keys: [key], reason: 'serverChange', provider: 'icloudKV' })

/** The keys of the changes that are heard of until `stop`. */
function listen() {
  const seen: string[] = []
  return { seen, stop: icloudKV.onRemoteChange!(e => seen.push(...e.keys)) }
}

/**
 * A module of the New Architecture. It drops an event that nobody listens to, so that those of a
 * kind are kept back until JS says that it does. A build from before that sends them at once.
 */
function turboModule(keepsBack = true): Fire {
  const listeners: Record<string, Set<Listener>> = {}
  const ready = new Set<string>()
  const heldBack: Parameters<Fire>[] = []
  const fire: Fire = (name, payload) => {
    if (keepsBack && !ready.has(name)) heldBack.push([name, payload])
    else for (const listener of listeners[name] ?? []) listener(payload)
  }
  const emitter = (name: string) => (listener: Listener) => {
    const all = (listeners[name] ??= new Set()).add(listener)
    return { remove: () => all.delete(listener) }
  }
  const eventsReady = (name: string): void => {
    ready.add(name)
    for (const event of heldBack.splice(0)) fire(...event)
  }
  native.setTurboModule({
    ...native.module,
    onRemoteChange: emitter('remoteChange'),
    onAccountChange: emitter('accountChange'),
    onAssetProgress: emitter('assetProgress'),
    eventsReady: keepsBack ? eventsReady : undefined,
  })
  return fire
}

beforeEach(() => {
  native.reset()
  __resetNativeModuleCache()
})

afterEach(() => {
  jest.restoreAllMocks()
})

describe('native events', () => {
  it('from before the first listener wait for one of their kind', () => {
    const fire = turboModule()
    fire('remoteChange', change('a'))
    fire('accountChange', { status: 'noAccount', identityChanged: false, provider: 'icloudKV' })
    const { seen, stop } = listen()
    stop()
    expect(seen).toEqual(['a'])

    const statuses: string[] = []
    icloudKV.onAccountChange!(e => statuses.push(e.status))()
    expect(statuses).toEqual(['noAccount'])
  })

  it('reach a listener until it stops, whatever the native build', async () => {
    await each<() => Fire>({
      'the New Architecture': () => turboModule(),
      'a build that keeps nothing back': () => turboModule(false),
      // React Native's TurboModuleRegistry answers with this one as well, so having come from
      // there does not make a module one of the New Architecture.
      'the old architecture': () => native.emit,
    }, (start) => {
      __resetNativeModuleCache()
      const fire = start()
      const { seen, stop } = listen()
      const bytes: number[] = []
      const stopProgress = assets.onProgress(e => bytes.push(e.bytesTransferred))
      const fireBoth = (key: string, bytesTransferred: number): void => {
        fire('remoteChange', change(key))
        fire('assetProgress', { recordName: 'r', fieldName: 'f', bytesTransferred, bytesTotal: 10 })
      }
      fireBoth('a', 5)
      stop()
      stopProgress()
      fireBoth('b', 10)
      expect(seen).toEqual(['a'])
      expect(bytes).toEqual([5])
    })
  })

  it('are asked for once the listener is there, since they come right then', () => {
    native.module.eventsReady.mockImplementation((name: string) => native.emit(name, change('early')))
    const { seen, stop } = listen()
    stop()
    expect(native.module.eventsReady.mock.calls).toEqual([['remoteChange']])
    expect(seen).toEqual(['early'])
  })

  it('never come where there is no native module, which only a call says', async () => {
    const rn = jest.requireMock<Record<string, unknown>>('react-native')
    // One that is not linked into the app, and react-native-web, which has no registry at all.
    await each({ 'an app without it': { get: () => null }, 'the web': undefined }, async (TurboModuleRegistry) => {
      jest.replaceProperty(rn, 'TurboModuleRegistry', TurboModuleRegistry)
      jest.replaceProperty(rn, 'NativeModules', TurboModuleRegistry && {})
      __resetNativeModuleCache()
      const { seen, stop } = listen()
      native.emit('remoteChange', change('a'))
      stop()
      expect(seen).toEqual([])
      expect(await icloudKV.isAvailable()).toBe(false)
      await expect(icloudKV.getItem('k')).rejects.toMatchObject({ code: ErrorCode.UNSUPPORTED_PLATFORM })
    })
  })
})
