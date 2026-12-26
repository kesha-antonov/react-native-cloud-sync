import { native } from './fakes'

// Required rather than imported: the plugin is outside this package's TS
// `rootDir`, and a static import pulls it into the typecheck of `src/`.
type CloudSyncPlugin = (config: Record<string, unknown>, options: unknown) => unknown
// eslint-disable-next-line @typescript-eslint/no-require-imports
const withCloudSync = (require('../../plugin/src') as { default: CloudSyncPlugin }).default

type Mod = (c: Record<string, unknown>) => Promise<{ modResults: Record<string, unknown> }>

async function runMod(
  options: Record<string, unknown>,
  kind: 'infoPlist' | 'entitlements',
  modResults: Record<string, unknown> = {}
): Promise<Record<string, unknown>> {
  const config = withCloudSync(
    { name: 'App', slug: 'app', ios: { bundleIdentifier: 'com.example.app' } },
    options
  ) as { mods?: { ios?: Record<string, Mod> } }
  const out = await config.mods?.ios?.[kind]?.({
    ...config,
    modResults,
    modRequest: { platform: 'ios', modName: kind, projectRoot: '/', platformProjectRoot: '/ios', introspect: true },
  })
  return out?.modResults ?? {}
}

const plistOf = (options: Record<string, unknown>) => runMod(options, 'infoPlist')
const containersOf = async (options: Record<string, unknown>): Promise<unknown> =>
  (await runMod(options, 'entitlements'))['com.apple.developer.icloud-container-identifiers']

beforeEach(() => {
  native.reset()
})

describe('config plugin', () => {
  it('names the same container in Info.plist and in the entitlements', async () => {
    const container = 'iCloud.com.example-co.my_app'
    const plist = await plistOf({ containerIdentifier: container })
    expect(plist.RNCloudSyncContainerIdentifier).toBe(container)
    // Documents are off by default, so no Files.app folder.
    expect(plist.NSUbiquitousContainers).toBeUndefined()
    expect(await containersOf({ containerIdentifier: container })).toEqual([container])
    expect(await containersOf({})).toEqual(['iCloud.com.example.app'])
  })

  it('declares the container of the services that are on', async () => {
    // Native code builds a CKContainer from RNCloudSyncContainerIdentifier, and
    // doing that without the CloudKit service traps inside CloudKit.
    const documents = await plistOf({ cloudKit: false, iCloudDocuments: true })
    expect(documents.RNCloudSyncContainerIdentifier).toBeUndefined()
    expect(documents.RNCloudSyncDocumentsContainerIdentifier).toBe('iCloud.com.example.app')
    expect((await plistOf({ cloudKit: false })).RNCloudSyncContainerIdentifier).toBeUndefined()

    const both = await plistOf({
      iCloudDocuments: true, documentsFolderName: 'Notes', documentsVisibleInFiles: false,
      cloudKit: null, containerIdentifier: null,
    })
    expect(both.RNCloudSyncContainerIdentifier).toBe('iCloud.com.example.app')
    expect(both.NSUbiquitousContainers).toEqual({
      'iCloud.com.example.app': {
        NSUbiquitousContainerIsDocumentScopePublic: false,
        NSUbiquitousContainerName: 'Notes',
        NSUbiquitousContainerSupportedFolderLevels: 'Any',
      },
    })
  })

  it('keeps a key-value store the app has already named', async () => {
    const key = 'com.apple.developer.ubiquity-kvstore-identifier'
    const shared = '$(TeamIdentifierPrefix)com.example.shared'
    expect((await runMod({}, 'entitlements', { [key]: shared }))[key]).toBe(shared)
    expect((await runMod({}, 'entitlements'))[key]).toBe('$(TeamIdentifierPrefix)$(CFBundleIdentifier)')
  })

  it('refuses a container identifier that is none, instead of writing it into the entitlements', async () => {
    for (const containerIdentifier of [
      'iCloud.*', 'iCloud.com.example.*', '$(TeamIdentifierPrefix)com.example.app', 'com.example.app', 'iCloud.',
      'iCloud.com..app', 'iCloud.com.example.app\n<key>x</key>',
      ['iCloud.com.example.app'], { toString: () => 'iCloud.com.example.app' }, 42,
    ])
      for (const kind of ['entitlements', 'infoPlist'] as const)
        await expect(runMod({ containerIdentifier }, kind)).rejects.toThrow('Invalid iCloud container identifier')
  })

  it('refuses options of the wrong type', async () => {
    const noFlags = { documentsVisibleInFiles: 'false', iCloudDocuments: 'false', cloudKit: 0, keyValueStore: 'no' }
    for (const [name, value] of Object.entries(noFlags))
      await expect(plistOf({ iCloudDocuments: true, [name]: value }))
        .rejects.toThrow(`${name} must be true or false, not ${JSON.stringify(value)}`)
    for (const documentsFolderName of [42, '', '  ', ['Notes'], true])
      await expect(plistOf({ iCloudDocuments: true, documentsFolderName }))
        .rejects.toThrow('documentsFolderName must be a non-empty string')
  })

  it('uses the config plugins of the app\'s own expo, an optional peer', () => {
    const wrapped: string[] = []
    jest.isolateModules(() => {
      jest.doMock('expo/config-plugins', () => ({
        createRunOncePlugin: (plugin: unknown, name: string) => {
          wrapped.push(name)
          return plugin
        },
      }), { virtual: true })
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../../plugin/src')
      }
      finally {
        jest.dontMock('expo/config-plugins')
      }
    })
    expect(wrapped).toEqual(['react-native-cloud-sync'])
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    expect(require('../../package.json')).toMatchObject({
      peerDependencies: { expo: '*' },
      // Bare React Native apps have no `expo`, and must not be told to install it.
      peerDependenciesMeta: { expo: { optional: true } },
    })
  })
})
