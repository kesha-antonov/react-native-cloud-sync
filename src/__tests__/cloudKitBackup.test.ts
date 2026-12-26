import { configureCloudKit, __resetConfig } from '../config'
import { type CloudSyncError, ErrorCode } from '../errors'
import { type BackupProgressEvent, cloudKitBackup } from '../providers/cloudKitBackup'
import { native, serveCloudKit } from './fakes'

const { ckSaveAsset, ckFetchAsset, ckCancelAsset, ckDeleteRecord } = native.module

const offline = Object.assign(new Error('offline'), { code: ErrorCode.NETWORK_UNAVAILABLE })
const outcome = (work: Promise<unknown>): Promise<unknown> => work.then(value => value, (e: CloudSyncError) => e.code)
/** The system reports how far a transfer is. */
const move = (bytesTransferred: number, bytesTotal: number, of: object = {}): void =>
  native.emit('assetProgress', { recordName: 'backup', fieldName: 'file', bytesTransferred, bytesTotal, ...of })

afterEach(() => {
  native.reset()
  __resetConfig()
})

it('is one file under a name of its own, or under the one the app gives', async () => {
  const calls: unknown[][] = []
  for (const [name, answer] of Object.entries({ ckSaveAsset, ckFetchAsset, ckCancelAsset, ckDeleteRecord }))
    answer.mockImplementation((...args: unknown[]) => {
      calls.push([name, ...args])
      // Which nobody has asked to hear of.
      move(1, 2)
      return Promise.resolve(name === 'ckFetchAsset' ? args[3] : true)
    })
  await cloudKitBackup.save('/db')
  // None has been saved, or it is not wanted anywhere in particular.
  expect(await cloudKitBackup.restore()).toBeNull()
  expect(await cloudKitBackup.cancel()).toBe(true)
  await cloudKitBackup.remove()
  expect(calls.splice(0)).toEqual([
    ['ckSaveAsset', 'KVBlob', 'backup', 'file', '/db', null],
    ['ckFetchAsset', 'backup', 'file', null, null],
    ['ckCancelAsset', 'backup', 'file'],
    // A transfer that is still running would bring it back.
    ['ckCancelAsset', 'backup', 'file'],
    ['ckDeleteRecord', 'backup', null],
  ])

  const names = { recordName: 'export', fieldName: 'db', zoneName: 'Exports' }
  await cloudKitBackup.save('/db', names)
  expect(await cloudKitBackup.restore({ ...names, destinationUri: '/docs/db' })).toBe('/docs/db')
  await cloudKitBackup.cancel(names)
  await cloudKitBackup.remove(names)
  expect(calls).toEqual([
    ['ckSaveAsset', 'KVBlob', 'export', 'db', '/db', 'Exports'],
    ['ckFetchAsset', 'export', 'db', 'Exports', '/docs/db'],
    ['ckCancelAsset', 'export', 'db'],
    ['ckCancelAsset', 'export', 'db'],
    ['ckDeleteRecord', 'export', 'Exports'],
  ])
})

it('tells about its own transfer, as long as that runs', async () => {
  const seen: BackupProgressEvent[] = []
  const onProgress = (e: BackupProgressEvent): void => void seen.push(e)
  for (const [asset, start] of [
    [ckSaveAsset, () => cloudKitBackup.save('/db', { onProgress })],
    [ckFetchAsset, () => cloudKitBackup.restore({ onProgress })],
  ] as const)
    for (const end of [() => Promise.resolve(undefined), () => Promise.reject(offline)]) {
      asset.mockImplementationOnce(() => {
        // An older backup does not say how large it is.
        move(1, 0)
        move(250, 500)
        move(1, 2, { recordName: 'another' })
        move(1, 2, { fieldName: 'thumbnail' })
        return end()
      })
      await outcome(start())
      move(500, 500)
      expect(seen.splice(0)).toEqual([
        { bytesTransferred: 1, bytesTotal: 0, fraction: 0 }, { bytesTransferred: 250, bytesTotal: 500, fraction: 0.5 },
      ])
    }
})

it('is only removed once its transfer has been stopped, which cannot be done over REST', async () => {
  ckDeleteRecord.mockRejectedValueOnce(offline)
  expect(await outcome(cloudKitBackup.remove())).toBe(ErrorCode.NETWORK_UNAVAILABLE)
  ckCancelAsset.mockRejectedValueOnce(offline)
  expect(await outcome(cloudKitBackup.remove())).toBe(ErrorCode.NETWORK_UNAVAILABLE)
  expect(ckDeleteRecord).toHaveBeenCalledTimes(1)

  native.setPlatform('android')
  const { config, requests } = serveCloudKit()
  configureCloudKit(config)
  await cloudKitBackup.remove()
  expect(requests).toMatchObject([{ path: '/records/modify', names: ['backup'] }])
  expect(ckCancelAsset).toHaveBeenCalledTimes(2)
})
