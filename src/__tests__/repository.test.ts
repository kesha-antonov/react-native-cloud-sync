import { readFileSync } from 'fs'
import { join } from 'path'

// What can't run under Jest is held by its source, so that the fixes are not
// quietly taken back. The Swift code itself is exercised on a Mac.
const read = (path: string): string => readFileSync(join(__dirname, '..', '..', path), 'utf8')

it('the native code checks what goes into CloudKit and into file names', () => {
  const swift = read('ios/CloudSyncImpl.swift')
  // The default path of an asset is a hash, never the record name itself.
  expect(swift).not.toMatch(/appendingPathComponent\("rncs-\\\(recordName\)/)
  expect(swift).toMatch(/SHA256\.hash/)
  // CloudKit traps on a malformed identifier, so every record ID goes through the helper that checks it.
  for (const fn of ['validateRecordType', 'validateRecordName', 'validateZoneName', 'validateFieldName'])
    expect(swift).toContain(`static func ${fn}(`)
  expect(swift).not.toMatch(/(?<!try )recordID\(recordName, zoneName\)/)
  expect(swift).toMatch(/record\.recordType != recordType/)
})

it('the release keeps install scripts and the shared cache away from the publishing token', () => {
  const release = read('.github/workflows/release.yml')
  const [buildJob, publishJob] = release.split(/\n {2}publish:\n/)
  expect(buildJob).not.toMatch(/^\s+id-token:\s*write/m)
  expect(publishJob).toMatch(/^\s+id-token:\s*write/m)
  expect(publishJob).not.toMatch(/yarn install|npm ci|actions\/checkout/)
  expect(release).not.toMatch(/^\s+cache:\s*yarn/m)
})
