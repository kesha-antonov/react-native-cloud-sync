/* eslint-disable */
// Hand-built native mock, following react-native-background-downloader's
// __mocks__ pattern: a jest.fn() surface plus an event registry so tests can
// fire native events without a device.
//
// Deliberately does NOT `jest.requireActual('react-native')`. Loading the real
// RN index pulls in DevMenu, whose module-level TurboModuleRegistry.getEnforcing
// call throws under Jest. The library only touches four RN exports, so provide
// exactly those.

const eventCallbacks = {}

const mockModule = {
  getConstants: jest.fn(() => ({
    containerIdentifier: 'iCloud.test.container',
    hasICloudEntitlement: true,
  })),

  getAccountStatus: jest.fn(() => Promise.resolve('available')),
  isAvailable: jest.fn(() => Promise.resolve(true)),

  kvGetAccountStatus: jest.fn(() => Promise.resolve('available')),
  kvGetAccountId: jest.fn(() => Promise.resolve('_test-kv-account')),
  kvGetItem: jest.fn(() => Promise.resolve(null)),
  kvSetItem: jest.fn(() => Promise.resolve()),
  kvRemoveItem: jest.fn(() => Promise.resolve()),
  kvGetItems: jest.fn(() => Promise.resolve({})),
  kvSetItems: jest.fn(() => Promise.resolve([])),
  kvRemoveItems: jest.fn(() => Promise.resolve()),
  kvGetAllKeys: jest.fn(() => Promise.resolve([])),
  kvGetAllItems: jest.fn(() => Promise.resolve({})),
  kvSync: jest.fn(() => Promise.resolve(true)),
  kvGetUsage: jest.fn(() => Promise.resolve({
    usedBytes: 0,
    totalBytes: 1024 * 1024,
    keyCount: 0,
    maxKeys: 1024,
  })),

  ckGetUserId: jest.fn(() => Promise.resolve('_test-user')),
  ckGetRecord: jest.fn(() => Promise.resolve(null)),
  ckSaveRecord: jest.fn(() => Promise.resolve()),
  ckDeleteRecord: jest.fn(() => Promise.resolve(true)),
  ckGetRecords: jest.fn((recordType, names) => Promise.resolve(names.map(key => ({ key })))),
  ckSaveRecords: jest.fn(() => Promise.resolve([])),
  ckDeleteRecords: jest.fn(() => Promise.resolve([])),
  ckListRecordNames: jest.fn(() => Promise.resolve([])),
  ckQueryRecordNames: jest.fn(() => Promise.resolve([])),
  ckCreateZone: jest.fn(() => Promise.resolve()),
  ckDeleteZone: jest.fn(() => Promise.resolve()),
  ckListZones: jest.fn(() => Promise.resolve([])),
  ckSaveAsset: jest.fn(() => Promise.resolve()),
  ckFetchAsset: jest.fn(() => Promise.resolve(null)),
  ckCancelAsset: jest.fn(() => Promise.resolve(false)),

  docIsAvailable: jest.fn(() => Promise.resolve(true)),
  docSave: jest.fn((fileUri, name) => Promise.resolve('file:///icloud/Documents/' + name)),
  docFetch: jest.fn(() => Promise.resolve(null)),
  docList: jest.fn(() => Promise.resolve([])),
  docRemove: jest.fn(() => Promise.resolve(false)),

  eventsReady: jest.fn(),
  setLogsEnabled: jest.fn(),

  addListener: jest.fn(),
  removeListeners: jest.fn(),
}

class MockNativeEventEmitter {
  addListener (name, cb) {
    eventCallbacks[name] = eventCallbacks[name] ?? []
    eventCallbacks[name].push(cb)
    return {
      remove: () => {
        eventCallbacks[name] = (eventCallbacks[name] ?? []).filter(c => c !== cb)
      },
    }
  }

  removeAllListeners (name) {
    delete eventCallbacks[name]
  }
}

// `platform` is mutable so a test can exercise the Android/web branches.
const state = { platform: 'ios', turboModule: null, appState: 'active' }
const appStateCallbacks = []

jest.mock('react-native', () => ({
  get Platform () {
    return { OS: state.platform, select: objs => objs[state.platform] ?? objs.default }
  },
  NativeModules: { RNCloudSync: mockModule },
  // Without a TurboModule, on the old architecture, React Native answers here with
  // the module `NativeModules` has.
  TurboModuleRegistry: {
    get: () => state.turboModule ?? mockModule,
    getEnforcing: () => state.turboModule ?? mockModule,
  },
  NativeEventEmitter: MockNativeEventEmitter,
  // The store's auto-flush wiring listens for foreground transitions. Provided
  // here so a test can drive one with `__RNCloudSync.setAppState('active')`.
  AppState: {
    get currentState () {
      return state.appState
    },
    addEventListener (type, cb) {
      if (type !== 'change') return { remove: () => undefined }
      appStateCallbacks.push(cb)
      return {
        remove: () => {
          const i = appStateCallbacks.indexOf(cb)
          if (i >= 0) appStateCallbacks.splice(i, 1)
        },
      }
    },
  },
}))

global.__RNCloudSync = {
  module: mockModule,
  /** Fire a native event, as the old-architecture emitter would. */
  emit (name, payload) {
    for (const cb of eventCallbacks[name] ?? []) cb(payload)
  },
  /** Switch the reported platform for a test. */
  setPlatform (os) {
    state.platform = os
  },
  /** Drive an AppState transition, e.g. to trigger the store's auto-flush. */
  setAppState (next) {
    state.appState = next
    for (const cb of appStateCallbacks) cb(next)
  },
  /** Run the new-architecture code path instead of the bridge one. */
  setTurboModule (m) {
    state.turboModule = m
  },
  reset () {
    for (const key of Object.keys(eventCallbacks)) delete eventCallbacks[key]
    state.platform = 'ios'
    state.turboModule = null
    state.appState = 'active'
    appStateCallbacks.length = 0
  },
}
