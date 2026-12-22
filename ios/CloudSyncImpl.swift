import CloudKit
import CryptoKit
import Foundation

/// All CloudKit and NSUbiquitousKeyValueStore logic.
///
/// The ObjC++ bridge (`RNCloudSync.mm`) is deliberately thin - it only
/// adapts between the two React Native architectures and forwards here. Keeping
/// the real work in Swift is what makes CloudKit's async API tolerable; the
/// same logic in Objective-C is a completion-block pyramid.
@objc public class CloudSyncImpl: NSObject {
    @objc public static let shared = CloudSyncImpl()

    static let recordTypeDefault = "KVBlob"
    static let valueField = "value"

    /// Where an asset's byte count is stashed alongside it, so a download can
    /// learn the total size before the transfer starts. `CKAsset` itself
    /// exposes no size until its bytes have already landed locally.
    static func sizeField(_ fieldName: String) -> String { "\(fieldName)__size" }

    /// CloudKit's documented per-record ceiling, excluding assets.
    static let maxRecordBytes = 1024 * 1024

    private var logsEnabled = false

    /// Emits (eventName, payload) to whichever architecture is listening. The
    /// bridge installs this; until it does, events are buffered (see below).
    ///
    /// `@objc` is required. Swift does not expose members to Objective-C
    /// automatically just because the class is `@objc` and inherits NSObject,
    /// so without it the bridge fails to compile with "property 'emit' not
    /// found on object of type 'CloudSyncImpl *'".
    ///
    /// Lock-guarded: the bridge sets this from the JS/module thread (and clears
    /// it from `dealloc` on whatever thread releases the module) while CloudKit
    /// callbacks and notification observers read it on their own queues. An
    /// unsynchronised Swift closure property is a data race on its retain
    /// count, which can crash across a reload.
    @objc public var emit: ((String, [String: Any]) -> Void)? {
        get {
            emitLock.lock()
            defer { emitLock.unlock() }
            return _emit
        }
        set {
            emitLock.lock()
            _emit = newValue
            emitLock.unlock()
        }
    }

    private var _emit: ((String, [String: Any]) -> Void)?
    private let emitLock = NSLock()

    /// Opaque identity of the bridge instance that installed `emit`.
    ///
    /// React Native holds two module instances briefly across a reload: the
    /// replacement installs its callback, and only then does the outgoing one
    /// dealloc. Without an identity check that dealloc tore down the *new*
    /// instance's callback and removed its notification observers, so remote
    /// change and account events stopped firing until the next reload.
    ///
    /// A raw pointer rather than a reference on purpose: `strong` would keep the
    /// bridge module alive forever behind this singleton, and `weak` is already
    /// nil by the time that module's `dealloc` runs - which is precisely where
    /// the comparison has to happen. It is only ever compared, never
    /// dereferenced.
    @objc public var emitOwner: UnsafeMutableRawPointer?

    private let kvStore = NSUbiquitousKeyValueStore.default

    /// Resolved once. `CKContainer(identifier:)` is not free, and the previous
    /// in-app implementation this replaces rebuilt it on every single call.
    ///
    /// Only ever built from a DECLARED identifier - never guessed.
    /// `CKContainer(identifier:)` with an identifier the app is not entitled to
    /// traps inside CloudKit (EXC_BREAKPOINT, uncatchable from Swift or ObjC).
    /// The old `iCloud.<bundle id>` fallback did exactly that in every app
    /// without a CloudKit container - a key-value-store-only app crashed the
    /// moment anything called `cloudKit.isAvailable()`. `nil` here means "no
    /// container declared"; every CloudKit path checks it and fails typed.
    ///
    /// A `static let`, not a `lazy var`: lazy initialisation is not thread-safe
    /// in Swift, and this is first touched from whichever queue gets there
    /// first - a JS call, or the `CKAccountChanged` observer. `static let` is
    /// initialised exactly once under `dispatch_once`.
    private static let sharedContainer: CKContainer? = {
        guard let identifier = declaredContainerIdentifier() else { return nil }
        return CKContainer(identifier: identifier)
    }()

    private var container: CKContainer? { Self.sharedContainer }

    private static let containerNotDeclaredMessage =
        "No CloudKit container is declared, so CloudKit is unavailable. Use the Expo config "
        + "plugin (cloudKit: true, the default), or in a bare project add the container id to "
        + "Info.plist as RNCloudSyncContainerIdentifier (a String, e.g. iCloud.com.your.app) "
        + "alongside the iCloud/CloudKit entitlements."

    private static func containerNotDeclaredError() -> CloudSyncError {
        return .coded(
            code: CloudSyncErrorCode.containerMisconfigured,
            message: containerNotDeclaredMessage,
            info: [:]
        )
    }

    private func requireContainer() throws -> CKContainer {
        guard let container = container else { throw Self.containerNotDeclaredError() }
        return container
    }

    // MARK: - Configuration

    /// The container id declared in the bundle's entitlement listing, if it is
    /// readable at all. `nil` means "could not confirm", never "definitely
    /// absent" - entitlements live in the code signature, and the API that reads
    /// those (`SecTaskCopyValueForEntitlement`) is not public on iOS.
    static func declaredContainerIdentifier() -> String? {
        // Written by the Expo config plugin. Entitlements are not readable from
        // the bundle at runtime, so without this a `containerIdentifier` passed
        // to the plugin never reached native code: every call silently used the
        // `iCloud.<bundle id>` fallback instead, i.e. a different container
        // from the one the app is actually entitled to.
        if let configured = Bundle.main.object(
            forInfoDictionaryKey: "RNCloudSyncContainerIdentifier"
        ) as? String, !configured.isEmpty {
            return configured
        }
        guard let ids = Bundle.main.object(
            forInfoDictionaryKey: "com.apple.developer.icloud-container-identifiers"
        ) as? [String] else { return nil }
        return ids.first
    }

    @objc public func getConstants() -> [String: Any] {
        return [
            // '' when nothing is declared - there is no guessed fallback any
            // more, since using a guessed container crashes inside CloudKit.
            "containerIdentifier": Self.declaredContainerIdentifier() ?? "",
            // A declaration, not proof of the entitlement itself: false means
            // CloudKit is off for this build (every CloudKit call rejects
            // ERR_CONTAINER_MISCONFIGURED), true means it was configured.
            "hasICloudEntitlement": Self.declaredContainerIdentifier() != nil,
        ]
    }

    @objc public func setLogsEnabled(_ enabled: Bool) {
        logsEnabled = enabled
    }

    private func log(_ message: String) {
        guard logsEnabled else { return }
        NSLog("[RNCloudSync] %@", message)
    }

    // MARK: - Observers

    /// Starts observing the two notifications that every library in this space
    /// either ignores or crashes on.
    @objc public func startObserving() {
        // Idempotent. Each bridge instance calls this from its init, and across
        // a reload the outgoing instance deliberately does NOT stop observing
        // (see `emitOwner`). Without this removal the singleton was registered
        // once per reload, so every KV change and account change reached JS
        // two, three, N times.
        NotificationCenter.default.removeObserver(self)
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(kvStoreDidChange(_:)),
            name: NSUbiquitousKeyValueStore.didChangeExternallyNotification,
            object: kvStore
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(identityDidChange(_:)),
            name: .NSUbiquityIdentityDidChange,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(ckAccountDidChange(_:)),
            name: .CKAccountChanged,
            object: nil
        )
        // Pull down anything already waiting so a cold start sees remote data.
        kvStore.synchronize()
    }

    @objc public func stopObserving() {
        NotificationCenter.default.removeObserver(self)
    }

    @objc private func kvStoreDidChange(_ note: Notification) {
        let userInfo = note.userInfo ?? [:]
        let keys = userInfo[NSUbiquitousKeyValueStoreChangedKeysKey] as? [String] ?? []
        let rawReason = userInfo[NSUbiquitousKeyValueStoreChangeReasonKey] as? Int

        let reason: String
        switch rawReason {
        case NSUbiquitousKeyValueStoreServerChange: reason = "serverChange"
        case NSUbiquitousKeyValueStoreInitialSyncChange: reason = "initialSync"
        case NSUbiquitousKeyValueStoreQuotaViolationChange: reason = "quotaViolation"
        case NSUbiquitousKeyValueStoreAccountChange: reason = "accountChange"
        default: reason = "unknown"
        }

        log("kv changed externally: \(reason), \(keys.count) key(s)")
        emit?("remoteChange", ["keys": keys, "reason": reason, "provider": "icloudKV"])
    }

    @objc private func identityDidChange(_ note: Notification) {
        // The event nobody handles. A different Apple ID is now signed in, so
        // any user-scoped state the app cached belongs to the previous user.
        log("iCloud identity changed")
        // Key-value status, not CloudKit's: this fires in KV-only apps too,
        // and asking CloudKit there would construct a container the app is not
        // entitled to.
        emit?("accountChange", [
            "status": kvAccountStatusString(),
            "identityChanged": true,
            "provider": "icloudKV",
        ])
    }

    @objc private func ckAccountDidChange(_ note: Notification) {
        // Posted by the system regardless of entitlements; asking CloudKit
        // about it in an app without a declared container would trap.
        guard container != nil else { return }
        userLock.lock()
        let previous = lastUserID
        userID = nil
        userGeneration += 1
        userLock.unlock()

        accountStatusString { status in
            let report: (Bool) -> Void = { identityChanged in
                self.emit?("accountChange", [
                    "status": status,
                    "identityChanged": identityChanged,
                    "provider": "cloudKit",
                ])
            }
            // `NSUbiquityIdentityDidChange` covers this only where iCloud Drive
            // or the key-value store is in use. A CloudKit-only app has to
            // compare the users itself to notice that another one signed in.
            guard status == "available", let previous = previous else {
                report(false)
                return
            }
            self.currentUserID { result in
                // Another user has been reported by the lookup itself.
                if case let .success(id) = result, id != previous { return }
                report(false)
            }
        }
    }

    // MARK: - User identity

    private let userLock = NSLock()
    /// The signed-in user, until the next account change.
    private var userID: String?
    /// The last user seen, kept across a sign-out to recognise a different one.
    private var lastUserID: String?
    /// Bumped by every account change, so a lookup started before it is not cached.
    private var userGeneration = 0

    private func currentUserID(_ completion: @escaping (Result<String, Error>) -> Void) {
        guard let container = container else {
            completion(.failure(Self.containerNotDeclaredError()))
            return
        }
        userLock.lock()
        let cached = userID
        let generation = userGeneration
        userLock.unlock()
        if let cached = cached {
            completion(.success(cached))
            return
        }

        // The call has no timeout of its own, and offline it can wait for days.
        let completion = Self.once(completion)
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + Self.userLookupTimeout) {
            completion(.failure(CKError(.networkUnavailable)))
        }
        container.fetchUserRecordID { id, error in
            guard let name = id?.recordName else {
                completion(.failure(error ?? CloudSyncError.coded(
                    code: CloudSyncErrorCode.accountUndetermined,
                    message: "CloudKit did not report the current user.",
                    info: [:]
                )))
                return
            }
            var switched = false
            self.userLock.lock()
            if self.userGeneration == generation {
                switched = self.lastUserID != nil && self.lastUserID != name
                self.userID = name
                self.lastUserID = name
            }
            self.userLock.unlock()
            // Reported from here, whoever asked: the lookup right after the
            // system's notification can fail, and a later one finds out then.
            if switched {
                self.emit?("accountChange", [
                    "status": "available",
                    "identityChanged": true,
                    "provider": "cloudKit",
                ])
            }
            completion(.success(name))
        }
    }

    private static let userLookupTimeout: TimeInterval = 30

    /// `completion`, ignoring every call after the first.
    private static func once<T>(_ completion: @escaping (T) -> Void) -> (T) -> Void {
        let lock = NSLock()
        var called = false
        return { value in
            lock.lock()
            let first = !called
            called = true
            lock.unlock()
            if first { completion(value) }
        }
    }

    /// An opaque id of the signed-in user, scoped to this app's container.
    @objc public func ckGetUserId(
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        currentUserID { result in
            switch result {
            case let .success(id): resolve(id)
            case let .failure(error):
                let mapped = CloudSyncError.from(error)
                reject(mapped.code, mapped.message, mapped.asNSError)
            }
        }
    }

    // MARK: - Account

    private func accountStatusString(_ completion: @escaping (String) -> Void) {
        guard let container = container else {
            completion("couldNotDetermine")
            return
        }
        container.accountStatus { status, _ in
            switch status {
            case .available: completion("available")
            case .noAccount: completion("noAccount")
            case .restricted: completion("restricted")
            case .temporarilyUnavailable: completion("temporarilyUnavailable")
            case .couldNotDetermine: completion("couldNotDetermine")
            @unknown default: completion("couldNotDetermine")
            }
        }
    }

    @objc public func getAccountStatus(
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        guard container != nil else {
            let error = Self.containerNotDeclaredError()
            reject(error.code, error.message, error.asNSError)
            return
        }
        accountStatusString { resolve($0) }
    }

    /// False, never a throw, when no container is declared - `isAvailable` is
    /// documented as safe to call on a render path.
    @objc public func isAvailable(
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        guard container != nil else {
            resolve(false)
            return
        }
        accountStatusString { resolve($0 == "available") }
    }

    /// Account status as the key-value store sees it, without CloudKit.
    ///
    /// `ubiquityIdentityToken` is non-nil exactly when an iCloud account is
    /// signed in with iCloud Drive/KV available to this app. It needs no
    /// CloudKit entitlement, so a KV-only app can call this safely - unlike
    /// `getAccountStatus`, which goes through `CKContainer` and raises a
    /// `CKException` when that entitlement is missing. It cannot tell
    /// "restricted" from "signed out"; both read as `noAccount`.
    private func kvAccountStatusString() -> String {
        return FileManager.default.ubiquityIdentityToken != nil ? "available" : "noAccount"
    }

    @objc public func kvGetAccountStatus(
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        resolve(kvAccountStatusString())
    }

    // MARK: - Key-value store

    @objc public func kvGetItem(
        _ key: String,
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        // `nil` here genuinely means absent - NSUbiquitousKeyValueStore has no
        // failure mode for a read - so returning it is not the silent-failure
        // anti-pattern this package is built to avoid.
        resolve(kvStore.string(forKey: key))
    }

    /// Apple's three documented ceilings for `NSUbiquitousKeyValueStore`.
    ///
    /// All three are enforced before the write, not discovered after it. The
    /// per-key one is the obvious one; the other two are the ones that actually
    /// bite in practice, and neither produces an error at the call site - the
    /// store simply stops accepting data and reports a
    /// `NSUbiquitousKeyValueStoreQuotaViolationChange` notification later, by
    /// which point the caller has long since been told the write succeeded.
    static let kvMaxBytesPerKey = 1024 * 1024
    static let kvMaxTotalBytes = 1024 * 1024
    static let kvMaxKeys = 1024

    /// Apple: "The maximum length for a key string is 64 bytes using UTF8 encoding."
    static let kvMaxKeyBytes = 64

    /// UTF-8 size of a key and its value, both of which count towards the total.
    ///
    /// Only string and data values are measured; the store also accepts numbers
    /// and booleans, whose contribution is negligible next to a payload and
    /// which have no meaningful byte length to ask for.
    private static func kvEntryBytes(_ key: String, _ value: Any?) -> Int {
        let keyBytes = key.lengthOfBytes(using: .utf8)
        if let text = value as? String { return keyBytes + text.lengthOfBytes(using: .utf8) }
        if let data = value as? Data { return keyBytes + data.count }
        return keyBytes
    }

    private func kvUsage() -> (bytes: Int, keys: Int) {
        let all = kvStore.dictionaryRepresentation
        return (all.reduce(0) { $0 + Self.kvEntryBytes($1.key, $1.value) }, all.count)
    }

    /// Two overlapping writes must not each measure the store before the other
    /// has written, or together they pass a limit neither passes alone.
    private let kvLock = NSLock()

    /// Writes every pair that fits and returns the ones that did not.
    ///
    /// The store is measured once per call rather than once per key: measuring
    /// walks everything in it, so a batch of N used to cost N full walks.
    private func kvWrite(_ entries: [(key: String, value: String)]) -> [(key: String, error: CloudSyncError)] {
        kvLock.lock()
        defer { kvLock.unlock() }

        var failures: [(key: String, error: CloudSyncError)] = []
        var usage = kvUsage()

        for (key, value) in entries {
            let keyBytes = key.lengthOfBytes(using: .utf8)
            if keyBytes == 0 || keyBytes > Self.kvMaxKeyBytes {
                failures.append((key, .coded(
                    code: CloudSyncErrorCode.invalidKey,
                    message: "An iCloud key-value store key must be 1-\(Self.kvMaxKeyBytes) UTF-8 bytes "
                        + "(got \(keyBytes)).",
                    info: [:]
                )))
                continue
            }

            let bytes = value.lengthOfBytes(using: .utf8)
            // Apple's per-key ceiling is 1 MB. Enforce it here with a typed error
            // rather than letting the write vanish server-side with no signal.
            if bytes > Self.kvMaxBytesPerKey {
                failures.append((key, .coded(
                    code: CloudSyncErrorCode.payloadTooLarge,
                    message: "Value is \(bytes) bytes; the iCloud key-value store allows "
                        + "\(Self.kvMaxBytesPerKey) per key.",
                    info: ["limitBytes": Self.kvMaxBytesPerKey, "actualBytes": bytes]
                )))
                continue
            }

            let existing = kvStore.object(forKey: key)
            // The 1 MB *total* is the limit that actually bites: a handful of large
            // values silently starves every other key, and the only signal is a
            // quota-violation notification that arrives long after the write was
            // reported as successful.
            let projected = usage.bytes + keyBytes + bytes
                - (existing == nil ? 0 : Self.kvEntryBytes(key, existing))
            if projected > Self.kvMaxTotalBytes {
                failures.append((key, .coded(
                    code: CloudSyncErrorCode.quotaExceeded,
                    message: "This write would put the iCloud key-value store at \(projected) bytes, "
                        + "over its \(Self.kvMaxTotalBytes)-byte total. Route larger values to "
                        + "CloudKit or Drive - the store facade's tiering does this for you.",
                    info: ["limitBytes": Self.kvMaxTotalBytes, "actualBytes": projected]
                )))
                continue
            }

            if existing == nil && usage.keys >= Self.kvMaxKeys {
                failures.append((key, .coded(
                    code: CloudSyncErrorCode.quotaExceeded,
                    message: "The iCloud key-value store already holds \(usage.keys) keys, its "
                        + "documented maximum of \(Self.kvMaxKeys).",
                    info: ["limitBytes": Self.kvMaxKeys, "actualBytes": usage.keys + 1]
                )))
                continue
            }

            kvStore.set(value, forKey: key)
            usage = (projected, usage.keys + (existing == nil ? 1 : 0))
        }

        // Schedules an upload; it does NOT confirm one. Callers are told this in
        // the JS docs so nobody reads a resolved promise as "stored in iCloud".
        kvStore.synchronize()
        return failures
    }

    @objc public func kvSetItem(
        _ key: String,
        value: String,
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        if let error = kvWrite([(key, value)]).first?.error {
            reject(error.code, error.message, error.asNSError)
            return
        }
        resolve(nil)
    }

    /// Every one of `keys` that exists, by key.
    @objc public func kvGetItems(
        _ keys: [String],
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        // Not a Swift dictionary: it treats two Unicode spellings of one text as
        // the same key, while the store and JavaScript keep them apart.
        let items = NSMutableDictionary()
        for key in keys {
            if let text = kvStore.string(forKey: key) { items.setObject(text, forKey: key as NSString) }
        }
        resolve(items)
    }

    /// Writes `values[i]` under `keys[i]`. Resolves the keys that failed, empty
    /// when all of them were written.
    @objc public func kvSetItems(
        _ keys: [String],
        values: [String],
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        resolve(kvWrite(Array(zip(keys, values)).map { (key: $0.0, value: $0.1) })
            .map { Self.failurePayload($0.key, $0.error) })
    }

    @objc public func kvRemoveItem(
        _ key: String,
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        kvRemoveItems([key], resolve: resolve, reject: reject)
    }

    @objc public func kvRemoveItems(
        _ keys: [String],
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        kvLock.lock()
        for key in keys { kvStore.removeObject(forKey: key) }
        kvStore.synchronize()
        kvLock.unlock()
        resolve(nil)
    }

    @objc public func kvGetAllKeys(
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        resolve(Array(kvStore.dictionaryRepresentation.keys))
    }

    /// Every key and value in one call.
    ///
    /// `dictionaryRepresentation` is already in memory, so this is one bridge
    /// hop where `kvGetAllKeys` + N `kvGetItem` calls would be N+1. Non-string
    /// values are skipped rather than coerced: the store accepts numbers, dates
    /// and data, and stringifying those would hand back something that does not
    /// round-trip through `kvSetItem`.
    @objc public func kvGetAllItems(
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        var items: [String: String] = [:]
        for (key, value) in kvStore.dictionaryRepresentation {
            if let text = value as? String { items[key] = text }
        }
        resolve(items)
    }

    @objc public func kvSync(
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        resolve(kvStore.synchronize())
    }

    /// How full the key-value store is, against its documented ceilings.
    ///
    /// Apple exposes no usage API, so this is measured from
    /// `dictionaryRepresentation` - which is a local plist, not a network call,
    /// so it is cheap enough to read on demand. Without it an app can only find
    /// out it is near the 1 MB total by hitting it, and hitting it is silent.
    @objc public func kvGetUsage(
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        let usage = kvUsage()
        resolve([
            "usedBytes": usage.bytes,
            "totalBytes": Self.kvMaxTotalBytes,
            "keyCount": usage.keys,
            "maxKeys": Self.kvMaxKeys,
        ])
    }

    // MARK: - CloudKit records

    private func requireDatabase() throws -> CKDatabase {
        return try requireContainer().privateCloudDatabase
    }

    private func recordID(_ recordName: String, _ zoneName: String?) throws -> CKRecord.ID {
        try Self.validateRecordName(recordName)
        guard let zoneName = zoneName else { return CKRecord.ID(recordName: recordName) }
        return CKRecord.ID(recordName: recordName, zoneID: try zoneID(zoneName))
    }

    private func zoneID(_ zoneName: String) throws -> CKRecordZone.ID {
        try Self.validateZoneName(zoneName)
        return CKRecordZone.ID(zoneName: zoneName, ownerName: CKCurrentUserDefaultName)
    }

    // MARK: - Identifier validation
    //
    // CloudKit validates record types, record names, zone names and field names
    // by raising an Objective-C exception (`CKException` /
    // `NSInvalidArgumentException`) from the initialiser or subscript - not by
    // returning an error. Swift cannot catch those, so an empty key, a
    // 256-character name or a field called `creationDate` coming from JS
    // terminated the app. Every one of those strings is caller- or data-supplied
    // (keys synced from another device, migrated from the key-value store), so
    // they are checked here first and rejected as ERR_INVALID_KEY.
    //
    // The rules below were established empirically against CloudKit itself:
    // lengths are counted in UTF-16 units, and the character rules apply to
    // record types and field names only.

    static let maxIdentifierLength = 255

    /// Field names CloudKit reserves for record metadata.
    static let reservedFieldNames: Set<String> = [
        "recordID", "recordType", "creationDate", "creatorUserRecordID",
        "modificationDate", "lastModifiedUserRecordID", "recordChangeTag",
    ]

    private static func isSchemaIdentifier(_ value: String, maxLength: Int) -> Bool {
        guard !value.isEmpty, value.utf16.count <= maxLength else { return false }
        for (index, scalar) in value.unicodeScalars.enumerated() {
            let isLetter = ("a"..."z").contains(scalar) || ("A"..."Z").contains(scalar)
            let isDigit = ("0"..."9").contains(scalar)
            let ok = index == 0 ? (isLetter || scalar == "_") : (isLetter || isDigit || scalar == "_")
            if !ok { return false }
        }
        return true
    }

    private static func invalidIdentifier(_ kind: String, _ value: String, _ rule: String) -> CloudSyncError {
        let shown = value.count > 64 ? "\(value.prefix(64))..." : value
        return .coded(
            code: CloudSyncErrorCode.invalidKey,
            message: "Invalid CloudKit \(kind) '\(shown)': \(rule).",
            info: [:]
        )
    }

    static func validateRecordType(_ recordType: String) throws {
        guard isSchemaIdentifier(recordType, maxLength: maxIdentifierLength) else {
            throw invalidIdentifier(
                "record type", recordType,
                "use 1-\(maxIdentifierLength) ASCII letters, digits or '_', not starting with a digit"
            )
        }
    }

    static func validateRecordName(_ recordName: String) throws {
        guard !recordName.isEmpty, recordName.utf16.count <= maxIdentifierLength else {
            throw invalidIdentifier(
                "record name", recordName, "must be 1-\(maxIdentifierLength) characters"
            )
        }
    }

    static func validateZoneName(_ zoneName: String) throws {
        guard !zoneName.isEmpty, zoneName.utf16.count <= maxIdentifierLength else {
            throw invalidIdentifier(
                "zone name", zoneName, "must be 1-\(maxIdentifierLength) characters"
            )
        }
    }

    /// Asset field names also carry a `__size` sibling (see `sizeField`), so
    /// they must leave room for that suffix under CloudKit's 255 limit.
    static func validateFieldName(_ fieldName: String) throws {
        let maxLength = maxIdentifierLength - "__size".utf16.count
        guard isSchemaIdentifier(fieldName, maxLength: maxLength),
              !reservedFieldNames.contains(fieldName) else {
            throw invalidIdentifier(
                "field name", fieldName,
                "use 1-\(maxLength) ASCII letters, digits or '_', not starting with a digit, "
                    + "and not a reserved name such as 'creationDate'"
            )
        }
    }

    /// Reads the value field, from the encrypted or the plain side of the record.
    ///
    /// A field is one or the other, never both: CloudKit records encryption in
    /// the schema, so a field written through `encryptedValues` is invisible to
    /// the plain subscript and vice versa. Reading the wrong side returns nil,
    /// which would look exactly like a missing record - hence the flag rather
    /// than trying both and hoping.
    private static func readValue(_ record: CKRecord?, encrypted: Bool) -> String? {
        guard let record = record else { return nil }
        return encrypted
            ? record.encryptedValues[Self.valueField] as? String
            : record[Self.valueField] as? String
    }

    // MARK: - Record batches
    //
    // Reading or writing one record at a time costs one round trip and one unit
    // of the rate-limit budget each. Everything below goes through CloudKit's
    // batch operations instead, and the single-record methods are batches of one.

    /// CloudKit's documented ceiling on records per operation.
    static let maxBatchRecords = 400
    /// CloudKit refuses a modify request above 2 MB. Kept below that, since
    /// record metadata counts towards it and is not measured here.
    static let maxBatchBytes = 1_500_000

    /// Bounded, so a large batch does not trip the rate limiter by itself.
    private let batchQueue: OperationQueue = {
        let queue = OperationQueue()
        queue.name = "RNCloudSync.batches"
        queue.maxConcurrentOperationCount = 3
        queue.qualityOfService = .userInitiated
        return queue
    }()

    /// Someone is waiting on these. At the default quality of service the system
    /// may hold a request back until it finds it convenient, and the default
    /// resource timeout is seven days - offline, a read simply never answered.
    private static func expedite(_ operation: CKDatabaseOperation) {
        let configuration = CKOperation.Configuration()
        configuration.qualityOfService = .userInitiated
        configuration.timeoutIntervalForRequest = 60
        configuration.timeoutIntervalForResource = 120
        operation.configuration = configuration
        operation.qualityOfService = .userInitiated
    }

    /// Collects one outcome per record across however many operations a batch
    /// is split into.
    private final class RecordBatch {
        enum Outcome {
            /// Read, written or deleted. Carries the record for a read, nil when absent.
            case done(CKRecord?)
            case failed(CloudSyncError)
        }

        let group = DispatchGroup()
        private let lock = NSLock()
        private var outcomes: [String: Outcome] = [:]

        /// The first outcome of a record stands.
        func settle(_ name: String, _ outcome: Outcome) {
            lock.lock()
            if outcomes[name] == nil { outcomes[name] = outcome }
            lock.unlock()
        }

        func outcome(_ name: String) -> Outcome? {
            lock.lock()
            defer { lock.unlock() }
            return outcomes[name]
        }
    }

    /// What a batch operation does with its records.
    private enum BatchAction {
        case fetch([CKRecord.ID])
        case save([CKRecord])
        case delete([CKRecord.ID])

        var names: [String] {
            switch self {
            case let .fetch(ids), let .delete(ids): return ids.map { $0.recordName }
            case let .save(records): return records.map { $0.recordID.recordName }
            }
        }

        /// The records `isIncluded` accepts, in at most two parts.
        func halves(where isIncluded: (String) -> Bool) -> [BatchAction] {
            func split<T>(_ items: [T]) -> [[T]] {
                let middle = (items.count + 1) / 2
                return [Array(items[..<middle]), Array(items[middle...])].filter { !$0.isEmpty }
            }
            switch self {
            case let .fetch(ids): return split(ids.filter { isIncluded($0.recordName) }).map { .fetch($0) }
            case let .delete(ids): return split(ids.filter { isIncluded($0.recordName) }).map { .delete($0) }
            case let .save(records):
                return split(records.filter { isIncluded($0.recordID.recordName) }).map { .save($0) }
            }
        }
    }

    private func run(_ action: BatchAction, on database: CKDatabase, into batch: RecordBatch) {
        let names = action.names
        // CloudKit calls an operation's blocks one after another, so this needs no lock.
        var isTooLarge = false

        let settle: (CKRecord.ID, Result<CKRecord?, Error>) -> Void = { id, result in
            switch result {
            case let .success(record):
                batch.settle(id.recordName, .done(record))
            case let .failure(error):
                let code = (error as? CKError)?.code
                if code == .limitExceeded && names.count > 1 {
                    // The request was too large, which says nothing about this record.
                    isTooLarge = true
                    return
                }
                if code == .unknownItem {
                    switch action {
                    // Absent is an answer to a read, and the end state a delete asks for.
                    case .fetch, .delete:
                        batch.settle(id.recordName, .done(nil))
                        return
                    case .save: break
                    }
                }
                batch.settle(id.recordName, .failed(CloudSyncError.from(error)))
            }
        }

        let finish: (Result<Void, Error>) -> Void = { [weak self] result in
            defer { batch.group.leave() }
            var failure: Error?
            if case let .failure(error) = result { failure = error }
            if (failure as? CKError)?.code == .limitExceeded { isTooLarge = true }

            if isTooLarge && names.count > 1, let self = self {
                for half in action.halves(where: { batch.outcome($0) == nil }) {
                    self.run(half, on: database, into: batch)
                }
                return
            }
            // A failure of the operation as a whole (no account, no network) is
            // reported here alone, without a word about each record. And a record
            // CloudKit never mentioned is not known to be absent.
            let error = failure.map { CloudSyncError.from($0) } ?? .coded(
                code: CloudSyncErrorCode.unknown,
                message: "CloudKit reported no outcome for this record.",
                info: [:]
            )
            for name in names { batch.settle(name, .failed(error)) }
        }

        let operation: CKDatabaseOperation
        switch action {
        case let .fetch(ids):
            let fetch = CKFetchRecordsOperation(recordIDs: ids)
            // Without this, reading a value also downloads every asset stored on
            // the same record.
            fetch.desiredKeys = [Self.valueField]
            fetch.perRecordResultBlock = { settle($0, $1.map { Optional($0) }) }
            fetch.fetchRecordsResultBlock = finish
            operation = fetch
        case let .save(records):
            let save = CKModifyRecordsOperation(recordsToSave: records, recordIDsToDelete: nil)
            // Last-write-wins, matching the REST client so both platforms
            // resolve concurrent writes the same way. `.ifServerRecordUnchanged`
            // would fail routine two-device writes on a change-tag conflict.
            save.savePolicy = .changedKeys
            // One bad record must not take the rest of the batch down with it.
            save.isAtomic = false
            save.perRecordSaveBlock = { settle($0, $1.map { Optional($0) }) }
            save.modifyRecordsResultBlock = finish
            operation = save
        case let .delete(ids):
            let delete = CKModifyRecordsOperation(recordsToSave: nil, recordIDsToDelete: ids)
            delete.isAtomic = false
            delete.perRecordDeleteBlock = { settle($0, $1.map { nil }) }
            delete.modifyRecordsResultBlock = finish
            operation = delete
        }

        Self.expedite(operation)
        operation.database = database
        batch.group.enter()
        batchQueue.addOperation(operation)
    }

    /// Runs `actions` and hands over the finished batch.
    private func runBatch(
        _ actions: [BatchAction],
        on database: CKDatabase,
        into batch: RecordBatch,
        completion: @escaping (RecordBatch) -> Void
    ) {
        for action in actions { run(action, on: database, into: batch) }
        batch.group.notify(queue: .global(qos: .userInitiated)) { completion(batch) }
    }

    private static func chunked<T>(_ items: [T]) -> [[T]] {
        return stride(from: 0, to: items.count, by: maxBatchRecords).map {
            Array(items[$0..<min($0 + maxBatchRecords, items.count)])
        }
    }

    /// The ids of `names`, each once. A name CloudKit would refuse - by raising an
    /// exception - becomes that record's own failure.
    private func recordIDs(
        _ names: [String], _ zoneName: String?, _ batch: RecordBatch
    ) throws -> [CKRecord.ID] {
        if let zoneName = zoneName { try Self.validateZoneName(zoneName) }
        var seen = Set<String>()
        return names.compactMap { name in
            guard seen.insert(name).inserted else { return nil }
            do {
                return try recordID(name, zoneName)
            } catch {
                batch.settle(name, .failed(CloudSyncError.from(error)))
                return nil
            }
        }
    }

    /// One failed record of a batch, as JS receives it.
    private static func failurePayload(_ name: String, _ error: CloudSyncError) -> [String: Any] {
        var payload = error.info
        payload["key"] = name
        payload["code"] = error.code
        payload["message"] = error.message
        return payload
    }

    private static func failures(of names: [String], in batch: RecordBatch) -> [[String: Any]] {
        var seen = Set<String>()
        return names.compactMap { name in
            guard seen.insert(name).inserted, case let .failed(error)? = batch.outcome(name) else { return nil }
            return failurePayload(name, error)
        }
    }

    private func fetchRecords(
        _ recordType: String, _ names: [String], _ zoneName: String?,
        completion: @escaping (RecordBatch) -> Void
    ) throws {
        let database = try requireDatabase()
        try Self.validateRecordType(recordType)
        let batch = RecordBatch()
        let ids = try recordIDs(names, zoneName, batch)
        runBatch(Self.chunked(ids).map { .fetch($0) }, on: database, into: batch, completion: completion)
    }

    private func saveRecords(
        _ recordType: String, _ entries: [(name: String, value: String)], _ zoneName: String?, encrypted: Bool,
        completion: @escaping (RecordBatch) -> Void
    ) throws {
        let database = try requireDatabase()
        try Self.validateRecordType(recordType)
        let batch = RecordBatch()
        // CloudKit refuses the same record twice in one operation. The last value wins.
        let values = Dictionary(entries.map { ($0.name, $0.value) }, uniquingKeysWith: { $1 })

        var actions: [BatchAction] = []
        var records: [CKRecord] = []
        var recordsBytes = 0
        for id in try recordIDs(entries.map { $0.name }, zoneName, batch) {
            let value = values[id.recordName] ?? ""
            let bytes = value.lengthOfBytes(using: .utf8)
            if bytes > Self.maxRecordBytes {
                batch.settle(id.recordName, .failed(.coded(
                    code: CloudSyncErrorCode.payloadTooLarge,
                    message: "Value is \(bytes) bytes; CloudKit records are limited to \(Self.maxRecordBytes). "
                        + "Use the store facade with tiering enabled to route large values to a CKAsset.",
                    info: ["limitBytes": Self.maxRecordBytes, "actualBytes": bytes]
                )))
                continue
            }
            let record = CKRecord(recordType: recordType, recordID: id)
            if encrypted {
                record.encryptedValues[Self.valueField] = value as CKRecordValue
            } else {
                record[Self.valueField] = value as CKRecordValue
            }
            if !records.isEmpty
                && (records.count == Self.maxBatchRecords || recordsBytes + bytes > Self.maxBatchBytes) {
                actions.append(.save(records))
                records = []
                recordsBytes = 0
            }
            records.append(record)
            recordsBytes += bytes
        }
        if !records.isEmpty { actions.append(.save(records)) }
        runBatch(actions, on: database, into: batch, completion: completion)
    }

    private func deleteRecords(
        _ names: [String], _ zoneName: String?, completion: @escaping (RecordBatch) -> Void
    ) throws {
        let database = try requireDatabase()
        let batch = RecordBatch()
        let ids = try recordIDs(names, zoneName, batch)
        runBatch(Self.chunked(ids).map { .delete($0) }, on: database, into: batch, completion: completion)
    }

    /// A read outcome with the record type checked.
    ///
    /// The record type is part of the read contract, not just the write. A record
    /// name is shared across types, so without this a `KVBlob` (or any other type)
    /// occupying an encrypted provider's `rncs-enc.<key>` name was read as if it
    /// were an `EncryptedKVBlob` - a downgrade the caller cannot see.
    private static func readOutcome(
        _ name: String, _ recordType: String, in batch: RecordBatch
    ) -> Result<CKRecord?, CloudSyncError> {
        switch batch.outcome(name) {
        case let .done(record)?:
            if let record = record, record.recordType != recordType {
                return .failure(.coded(
                    code: CloudSyncErrorCode.invalidKey,
                    message: "Record '\(name)' has type '\(record.recordType)', not the "
                        + "expected '\(recordType)'. It was not read.",
                    info: [:]
                ))
            }
            return .success(record)
        case let .failed(error)?:
            return .failure(error)
        case nil:
            return .failure(.coded(
                code: CloudSyncErrorCode.unknown,
                message: "CloudKit reported no outcome for this record.",
                info: [:]
            ))
        }
    }

    @objc public func ckGetRecord(
        _ recordType: String,
        recordName: String,
        zoneName: String?,
        encrypted: Bool,
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        do {
            try fetchRecords(recordType, [recordName], zoneName) { batch in
                switch Self.readOutcome(recordName, recordType, in: batch) {
                case let .success(record):
                    resolve(Self.readValue(record, encrypted: encrypted))
                case let .failure(error):
                    reject(error.code, error.message, error.asNSError)
                }
            }
        } catch {
            let mapped = CloudSyncError.from(error)
            reject(mapped.code, mapped.message, mapped.asNSError)
        }
    }

    /// Reads many records. Resolves one entry per distinct name: `{key}` for an
    /// absent record, `{key, value, modifiedAt}` for a present one, and
    /// `{key, code, message}` for one that could not be read.
    @objc public func ckGetRecords(
        _ recordType: String,
        recordNames: [String],
        zoneName: String?,
        encrypted: Bool,
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        do {
            try fetchRecords(recordType, recordNames, zoneName) { batch in
                var seen = Set<String>()
                resolve(recordNames.compactMap { name -> [String: Any]? in
                    guard seen.insert(name).inserted else { return nil }
                    switch Self.readOutcome(name, recordType, in: batch) {
                    case let .success(record):
                        var entry: [String: Any] = ["key": name]
                        if let value = Self.readValue(record, encrypted: encrypted) {
                            entry["value"] = value
                            if let modified = record?.modificationDate {
                                entry["modifiedAt"] = (modified.timeIntervalSince1970 * 1000).rounded()
                            }
                        }
                        return entry
                    case let .failure(error):
                        return Self.failurePayload(name, error)
                    }
                })
            }
        } catch {
            let mapped = CloudSyncError.from(error)
            reject(mapped.code, mapped.message, mapped.asNSError)
        }
    }

    /// - Parameter encrypted: write through `CKRecord.encryptedValues`, so the
    ///   value is end-to-end encrypted by CloudKit itself. The key lives in the
    ///   user's iCloud Keychain and never reaches Apple's servers, which also
    ///   means no server-side path - including CloudKit Web Services, and so
    ///   this package's Android and web support - can ever read it back.
    @objc public func ckSaveRecord(
        _ recordType: String,
        recordName: String,
        value: String,
        zoneName: String?,
        encrypted: Bool,
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        do {
            try saveRecords(recordType, [(recordName, value)], zoneName, encrypted: encrypted) { batch in
                // Inspecting this result is the entire point. Discarding it -
                // which both cryptoc's module and jacobp100's library did - turns
                // every failed write into a reported success.
                if case let .failed(error)? = batch.outcome(recordName) {
                    reject(error.code, error.message, error.asNSError)
                    return
                }
                resolve(nil)
            }
        } catch {
            let mapped = CloudSyncError.from(error)
            reject(mapped.code, mapped.message, mapped.asNSError)
        }
    }

    /// Writes `values[i]` to `recordNames[i]`. Resolves the records that failed,
    /// empty when all of them were saved.
    @objc public func ckSaveRecords(
        _ recordType: String,
        recordNames: [String],
        values: [String],
        zoneName: String?,
        encrypted: Bool,
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        do {
            let entries = zip(recordNames, values).map { (name: $0, value: $1) }
            try saveRecords(recordType, entries, zoneName, encrypted: encrypted) { batch in
                resolve(Self.failures(of: recordNames, in: batch))
            }
        } catch {
            let mapped = CloudSyncError.from(error)
            reject(mapped.code, mapped.message, mapped.asNSError)
        }
    }

    @objc public func ckDeleteRecord(
        _ recordName: String,
        zoneName: String?,
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        do {
            try deleteRecords([recordName], zoneName) { batch in
                if case let .failed(error)? = batch.outcome(recordName) {
                    reject(error.code, error.message, error.asNSError)
                    return
                }
                resolve(true)
            }
        } catch {
            let mapped = CloudSyncError.from(error)
            reject(mapped.code, mapped.message, mapped.asNSError)
        }
    }

    /// Resolves the records that could not be deleted, empty when all are gone.
    @objc public func ckDeleteRecords(
        _ recordNames: [String],
        zoneName: String?,
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        do {
            try deleteRecords(recordNames, zoneName) { batch in
                resolve(Self.failures(of: recordNames, in: batch))
            }
        } catch {
            let mapped = CloudSyncError.from(error)
            reject(mapped.code, mapped.message, mapped.asNSError)
        }
    }

    @objc public func ckQueryRecordNames(
        _ recordType: String,
        zoneName: String?,
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        do {
            let database = try requireDatabase()
            try Self.validateRecordType(recordType)
            let zoneID = try zoneName.map { try self.zoneID($0) }

            var names: [String] = []

            // CKQueryOperation returns one page of results and hands back a
            // cursor for the rest. Resolving on the first page silently
            // truncated getAllKeys(), and migrate() is built on getAllKeys() -
            // so it surfaced as a migration that quietly copied part of the
            // data and reported success. Follow the cursor to exhaustion.
            func run(_ operation: CKQueryOperation) {
                operation.zoneID = zoneID
                operation.desiredKeys = []
                Self.expedite(operation)
                // The name counts even when the record itself could not be read:
                // leaving it out would tell `migrate()` there was nothing to copy.
                operation.recordMatchedBlock = { recordID, _ in names.append(recordID.recordName) }
                operation.queryResultBlock = { result in
                    switch result {
                    case let .success(cursor):
                        guard let cursor = cursor else {
                            resolve(names)
                            return
                        }
                        run(CKQueryOperation(cursor: cursor))
                    case let .failure(error):
                        // The record type is created by the first save, so until
                        // then there is nothing to list.
                        if let ckError = error as? CKError, ckError.code == .unknownItem {
                            resolve(names)
                            return
                        }
                        let mapped = CloudSyncError.from(error)
                        reject(mapped.code, mapped.message, mapped.asNSError)
                    }
                }
                database.add(operation)
            }

            let query = CKQuery(recordType: recordType, predicate: NSPredicate(value: true))
            run(CKQueryOperation(query: query))
        } catch {
            let mapped = CloudSyncError.from(error)
            reject(mapped.code, mapped.message, mapped.asNSError)
        }
    }

    // MARK: - Zones

    @objc public func ckCreateZone(
        _ zoneName: String,
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        do {
            let database = try requireDatabase()
            try Self.validateZoneName(zoneName)
            let zone = CKRecordZone(zoneName: zoneName)
            let operation = CKModifyRecordZonesOperation(recordZonesToSave: [zone], recordZoneIDsToDelete: nil)
            Self.expedite(operation)
            // CloudKit can report the failure of the zone here alone, and then call
            // the operation as a whole a success.
            var zoneError: Error?
            operation.perRecordZoneSaveBlock = { _, result in
                if case let .failure(error) = result { zoneError = error }
            }
            operation.modifyRecordZonesResultBlock = { result in
                var failure = zoneError
                if case let .failure(error) = result { failure = zoneError ?? error }
                guard let failure = failure else {
                    resolve(nil)
                    return
                }
                let mapped = CloudSyncError.from(failure)
                reject(mapped.code, mapped.message, mapped.asNSError)
            }
            database.add(operation)
        } catch {
            let mapped = CloudSyncError.from(error)
            reject(mapped.code, mapped.message, mapped.asNSError)
        }
    }

    @objc public func ckDeleteZone(
        _ zoneName: String,
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        do {
            let database = try requireDatabase()
            let zoneID = try self.zoneID(zoneName)
            let operation = CKModifyRecordZonesOperation(recordZonesToSave: nil, recordZoneIDsToDelete: [zoneID])
            Self.expedite(operation)
            // CloudKit can report the failure of the zone here alone, and then call
            // the operation as a whole a success.
            var zoneError: Error?
            operation.perRecordZoneDeleteBlock = { _, result in
                if case let .failure(error) = result { zoneError = error }
            }
            operation.modifyRecordZonesResultBlock = { result in
                var failure = zoneError
                if case let .failure(error) = result { failure = zoneError ?? error }
                guard let failure = failure else {
                    resolve(nil)
                    return
                }
                let mapped = CloudSyncError.from(failure)
                reject(mapped.code, mapped.message, mapped.asNSError)
            }
            database.add(operation)
        } catch {
            let mapped = CloudSyncError.from(error)
            reject(mapped.code, mapped.message, mapped.asNSError)
        }
    }

    // MARK: - Assets

    /// In-flight asset transfers, keyed by record+field, so one can be
    /// cancelled by name.
    ///
    /// A `CKOperation` is cancellable, but only if someone kept a reference to
    /// it. Without this the `ERR_CANCELLED` code in the shared error vocabulary
    /// had no way of ever being produced, and a user who started a 500 MB
    /// backup by mistake had to wait it out or kill the app.
    ///
    /// Several at once for one key: two screens can ask for the same asset.
    private var activeAssetOperations: [String: [CKOperation]] = [:]
    private let assetOperationLock = NSLock()

    private static func transferKey(_ recordName: String, _ fieldName: String) -> String {
        return "\(recordName)\u{0}\(fieldName)"
    }

    private func trackOperation(_ operation: CKOperation, recordName: String, fieldName: String) {
        assetOperationLock.lock()
        activeAssetOperations[Self.transferKey(recordName, fieldName), default: []].append(operation)
        assetOperationLock.unlock()
    }

    /// Swaps `old` for `new` atomically, but only while `old` is still the
    /// tracked operation. False means it was cancelled (removed) meanwhile.
    private func replaceTrackedOperation(
        _ old: CKOperation, with new: CKOperation, recordName: String, fieldName: String
    ) -> Bool {
        let key = Self.transferKey(recordName, fieldName)
        assetOperationLock.lock()
        defer { assetOperationLock.unlock() }
        guard let index = activeAssetOperations[key]?.firstIndex(where: { $0 === old }) else { return false }
        activeAssetOperations[key]?[index] = new
        return true
    }

    /// Removes `operation` alone: another transfer of the same record+field may
    /// still be running, and has to stay cancellable.
    private func untrackOperation(_ operation: CKOperation, recordName: String, fieldName: String) {
        let key = Self.transferKey(recordName, fieldName)
        assetOperationLock.lock()
        activeAssetOperations[key]?.removeAll { $0 === operation }
        if activeAssetOperations[key]?.isEmpty == true {
            activeAssetOperations.removeValue(forKey: key)
        }
        assetOperationLock.unlock()
    }

    /// Cancels every in-flight `ckSaveAsset`/`ckFetchAsset` of this record+field.
    ///
    /// Resolves true when there was something to cancel. The cancelled
    /// operation's own promise rejects with `ERR_CANCELLED`, since CloudKit
    /// surfaces the cancellation as `CKError.operationCancelled`, which the
    /// error mapper already recognises.
    @objc public func ckCancelAsset(
        _ recordName: String,
        fieldName: String,
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        assetOperationLock.lock()
        let operations = activeAssetOperations.removeValue(forKey: Self.transferKey(recordName, fieldName))
        assetOperationLock.unlock()

        guard let operations = operations else {
            resolve(false)
            return
        }
        operations.forEach { $0.cancel() }
        resolve(true)
    }

    /// Uploads a local file as a CKAsset field.
    ///
    /// This is what makes values above the 1 MB record ceiling storable at all.
    /// No library surveyed does this: `react-native-icloud-kit` cannot store
    /// binary data (its field type is `string | number | null`), and
    /// react-native-cloud-storage left binary support open for 15 months, during
    /// which a user reported running out of memory base64-encoding files above
    /// 20 MB by hand.
    @objc public func ckSaveAsset(
        _ recordType: String,
        recordName: String,
        fieldName: String,
        fileUri: String,
        zoneName: String?,
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        do {
            let database = try requireDatabase()
            try Self.validateRecordType(recordType)
            try Self.validateFieldName(fieldName)
            let id = try recordID(recordName, zoneName)
            let fileURL = Self.fileURL(from: fileUri)

            guard FileManager.default.fileExists(atPath: fileURL.path) else {
                let error = CloudSyncError.coded(
                    code: CloudSyncErrorCode.unknown,
                    message: "No file at \(fileURL.path)",
                    info: [:]
                )
                reject(error.code, error.message, error.asNSError)
                return
            }

            let record = CKRecord(recordType: recordType, recordID: id)
            record[fieldName] = CKAsset(fileURL: fileURL)

            // Sized once, not per callback - the progress block fires often.
            let attributes = try? FileManager.default.attributesOfItem(atPath: fileURL.path)
            let totalBytes = (attributes?[.size] as? NSNumber)?.intValue ?? 0

            // Stored alongside the asset so `ckFetchAsset` can learn the size
            // before it starts downloading, and report real progress from the
            // first callback instead of only once the transfer completes -
            // CKAsset itself exposes no size until its bytes have landed.
            record[Self.sizeField(fieldName)] = totalBytes as CKRecordValue

            let operation = CKModifyRecordsOperation(recordsToSave: [record], recordIDsToDelete: nil)
            operation.savePolicy = .changedKeys

            // Progress is per-record; forward it so callers can drive a bar
            // instead of guessing. react-native-cloud-storage reports a single
            // global number with no file identity, which cannot be attributed
            // when more than one upload is in flight.
            operation.perRecordProgressBlock = { [weak self] _, progress in
                self?.emit?("assetProgress", [
                    "recordName": recordName,
                    "fieldName": fieldName,
                    "bytesTransferred": Int(progress * Double(totalBytes)),
                    "bytesTotal": totalBytes,
                ])
            }

            // CloudKit can report the failure of the record here alone, and then
            // call the operation as a whole a success.
            var recordError: Error?
            operation.perRecordSaveBlock = { _, result in
                if case let .failure(error) = result { recordError = error }
            }
            operation.modifyRecordsResultBlock = { [weak self, unowned operation] result in
                self?.untrackOperation(operation, recordName: recordName, fieldName: fieldName)
                var failure = recordError
                if case let .failure(error) = result { failure = recordError ?? error }
                guard let failure = failure else {
                    resolve(nil)
                    return
                }
                // A cancelled operation arrives here as
                // CKError.operationCancelled, which the mapper turns into
                // ERR_CANCELLED - so `ckCancelAsset` needs no special case.
                let mapped = CloudSyncError.from(failure)
                reject(mapped.code, mapped.message, mapped.asNSError)
            }
            trackOperation(operation, recordName: recordName, fieldName: fieldName)
            database.add(operation)
        } catch {
            let mapped = CloudSyncError.from(error)
            reject(mapped.code, mapped.message, mapped.asNSError)
        }
    }

    /// Downloads a CKAsset field and resolves the local file path it landed at,
    /// or nil when the record or field does not exist.
    ///
    /// Uses `CKFetchRecordsOperation` rather than `database.fetch(withRecordID:)`
    /// so the download reports progress the same way `ckSaveAsset` does - a
    /// plain completion-handler fetch gives no callback until the whole asset
    /// (which may be hundreds of MB) has already landed on disk. It first makes
    /// a cheap metadata-only request for the size field `ckSaveAsset` stashes
    /// next to the asset, so progress is reported in real bytes from the very
    /// first callback rather than jumping from 0 to 100% at the end - `CKAsset`
    /// itself exposes no size until its bytes have already landed.
    /// - Parameter destinationUri: where to put the downloaded bytes. Pass nil
    ///   for a temporary path this module chooses.
    ///
    ///   Worth passing for anything the user is going to keep or hand to a
    ///   share sheet: the default lands in `NSTemporaryDirectory`, which iOS
    ///   may reclaim at any time, under a name the caller did not choose. That
    ///   is fine for "restore straight back into the app" and wrong for
    ///   "export my data", which is the case that needs a real path.
    @objc public func ckFetchAsset(
        _ recordName: String,
        fieldName: String,
        zoneName: String?,
        destinationUri: String?,
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        do {
            let database = try requireDatabase()
            try Self.validateFieldName(fieldName)
            let id = try recordID(recordName, zoneName)

            // The size lookup is tracked as this transfer's operation from the
            // start, so `ckCancelAsset` during the lookup cancels it rather
            // than resolving false and letting the download run anyway.
            // `fetchAsset` swaps in the download operation only if the lookup
            // is still the tracked one; otherwise the transfer was cancelled.
            var sizeOperation: CKDatabaseOperation?
            sizeOperation = fetchKnownSize(database: database, id: id, fieldName: fieldName) { [weak self] knownSize in
                // Clearing the box breaks operation -> block -> box -> operation.
                let lookup = sizeOperation
                sizeOperation = nil
                guard let self = self, let sizeOperation = lookup else { return }
                self.fetchAsset(
                    database: database, id: id, recordName: recordName, fieldName: fieldName,
                    knownSize: knownSize, destinationUri: destinationUri,
                    replacing: sizeOperation,
                    resolve: resolve, reject: reject
                )
            }
            if let sizeOperation = sizeOperation {
                trackOperation(sizeOperation, recordName: recordName, fieldName: fieldName)
                database.add(sizeOperation)
            }
        } catch {
            let mapped = CloudSyncError.from(error)
            reject(mapped.code, mapped.message, mapped.asNSError)
        }
    }

    /// Best-effort lookup of the size `ckSaveAsset` stored alongside the asset.
    /// Never fails the caller - a missing size (an asset saved before this
    /// field existed, or any other error) just means progress falls back to
    /// reporting 0 until the transfer completes.
    private func fetchKnownSize(
        database: CKDatabase,
        id: CKRecord.ID,
        fieldName: String,
        completion: @escaping (Int) -> Void
    ) -> CKDatabaseOperation {
        let operation = CKFetchRecordsOperation(recordIDs: [id])
        operation.desiredKeys = [Self.sizeField(fieldName)]
        Self.expedite(operation)

        // Best-effort means exactly one call to `completion`, from whichever
        // block actually fires - never zero. Only `perRecordResultBlock` was
        // wired here, but CloudKit does not always get that far: a failure at
        // the OPERATION level (no signed-in account, before evaluating a
        // single record) fires the operation-level completion block instead
        // and never touches `perRecordResultBlock` at all. Without a fallback
        // there, `completion` was silently never called - which means
        // `ckFetchAsset`'s continuation into `fetchAsset` never runs, and the
        // whole promise hangs forever with no error, no timeout, and no way
        // for the caller to tell a stuck restore from a slow one.
        var settled = false
        let settle = { (size: Int) in
            if settled { return }
            settled = true
            completion(size)
        }

        operation.perRecordResultBlock = { _, result in
            guard case let .success(record) = result,
                  let size = record[Self.sizeField(fieldName)] as? Int else {
                settle(0)
                return
            }
            settle(Self.plausibleAssetSize(size))
        }
        operation.fetchRecordsResultBlock = { _ in
            // Only reaches here without having settled when no per-record
            // block fired at all - the operation-level failure case.
            settle(0)
        }
        // Added by the caller, after it has tracked the operation.
        return operation
    }

    /// Largest size field value trusted for progress reporting.
    static let maxPlausibleAssetBytes = 1 << 42 // 4 TiB

    /// The stored size is record data, written by whichever client saved the
    /// asset - another device, or anything holding the user's CloudKit Web
    /// Services token - so it is not trusted. A value near `Int.max` made
    /// `Int(progress * Double(totalBytes))` overflow and trap, crashing the
    /// app on the first progress callback of an otherwise valid download.
    static func plausibleAssetSize(_ size: Int) -> Int {
        return (0...maxPlausibleAssetBytes).contains(size) ? size : 0
    }

    /// Where a fetched asset lands when the caller names no destination.
    ///
    /// Derived from a digest rather than spliced from the names. `recordName`
    /// may legally contain `/` and `..` (CloudKit accepts both), so the old
    /// `tmp/rncs-<recordName>-<fieldName>` let a record named
    /// `x/../../Documents/db.sqlite` resolve outside the temporary directory -
    /// and the code below deletes whatever is at the destination before copying
    /// over it. The digest is fixed-length, one path component, and still
    /// stable per record+field, so repeated fetches reuse one file instead of
    /// accumulating.
    static func defaultAssetDestination(recordName: String, fieldName: String, zoneName: String?) -> URL {
        let identity = [zoneName ?? "", recordName, fieldName].joined(separator: "\u{0}")
        let digest = SHA256.hash(data: Data(identity.utf8))
            .map { String(format: "%02x", $0) }
            .joined()
        return FileManager.default.temporaryDirectory
            .appendingPathComponent("rncs-asset-\(digest)", isDirectory: false)
    }

    /// Puts a copy of `source` at `destination`, replacing a file that is there.
    ///
    /// The copy is made beside the destination first and then renamed over it, so
    /// a copy that fails half way (a full disk) leaves the previous file alone.
    static func replaceFile(at destination: URL, withCopyOf source: URL) throws {
        let fileManager = FileManager.default
        let staging = try fileManager.url(
            for: .itemReplacementDirectory, in: .userDomainMask, appropriateFor: destination, create: true
        )
        defer { try? fileManager.removeItem(at: staging) }
        let copy = staging.appendingPathComponent(destination.lastPathComponent)
        try fileManager.copyItem(at: source, to: copy)
        if rename(copy.path, destination.path) != 0 {
            // Another volume, or a document package over an existing one.
            _ = try fileManager.replaceItemAt(destination, withItemAt: copy)
        }
    }

    /// Makes sure a file can be put at `destination`, refusing a directory.
    ///
    /// A destination that named a directory - `FileSystem.documentDirectory`,
    /// say, by someone reading `destinationUri` as "put it in here" - would
    /// otherwise replace that whole directory. The type is read without following
    /// symlinks: a symlink is replaced (the link, not its target), which is what
    /// a copy-to-path means.
    static func prepareDestination(_ destination: URL) throws {
        let fileManager = FileManager.default
        let parent = destination.deletingLastPathComponent()
        if !fileManager.fileExists(atPath: parent.path) {
            try fileManager.createDirectory(at: parent, withIntermediateDirectories: true)
        }
        let attributes = try? fileManager.attributesOfItem(atPath: destination.path)
        if attributes?[.type] as? FileAttributeType == .typeDirectory {
            throw CloudSyncError.coded(
                code: CloudSyncErrorCode.unknown,
                message: "Destination \(destination.path) is a directory. Pass a file path, not a "
                    + "folder - an existing file there is replaced, a directory never is.",
                info: [:]
            )
        }
    }

    private func fetchAsset(
        database: CKDatabase,
        id: CKRecord.ID,
        recordName: String,
        fieldName: String,
        knownSize: Int,
        destinationUri: String?,
        replacing sizeOperation: CKOperation,
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        let operation = CKFetchRecordsOperation(recordIDs: [id])
        // Not the other assets the record may hold.
        operation.desiredKeys = [fieldName]
        var totalBytes = knownSize

        // Exactly one settlement. A per-record outcome is followed by the
        // operation-level block, and that block reports `.failure` (a
        // partialFailure) whenever the record failed - including the
        // `.unknownItem` case already resolved as nil, and a cancellation
        // already rejected. Settling twice is "Tried to resolve a promise more
        // than once" in React Native. CloudKit invokes these blocks serially on
        // the operation's queue, so a plain flag is enough.
        var settled = false
        let settleResolve: (Any?) -> Void = { value in
            if settled { return }
            settled = true
            resolve(value)
        }
        let settleReject: (String, String, NSError?) -> Void = { code, message, error in
            if settled { return }
            settled = true
            reject(code, message, error)
        }

        operation.perRecordProgressBlock = { [weak self] _, progress in
            guard let self = self, progress > 0 else { return }
            self.emit?("assetProgress", [
                "recordName": recordName,
                "fieldName": fieldName,
                "bytesTransferred": Int(progress * Double(totalBytes)),
                "bytesTotal": totalBytes,
            ])
        }

        operation.perRecordResultBlock = { [weak self] _, result in
            switch result {
            case let .success(record):
                guard let asset = record[fieldName] as? CKAsset,
                      let url = asset.fileURL else {
                    settleResolve(nil)
                    return
                }

                if totalBytes == 0 {
                    let attributes = try? FileManager.default.attributesOfItem(atPath: url.path)
                    totalBytes = (attributes?[.size] as? NSNumber)?.intValue ?? 0
                }
                self?.emit?("assetProgress", [
                    "recordName": recordName,
                    "fieldName": fieldName,
                    "bytesTransferred": totalBytes,
                    "bytesTotal": totalBytes,
                ])

                // CloudKit stores the download in a temporary location it
                // may reclaim, so copy it somewhere the caller controls
                // before handing back a path.
                let destination = destinationUri.map { Self.fileURL(from: $0) }
                    ?? Self.defaultAssetDestination(
                        recordName: recordName, fieldName: fieldName, zoneName: id.zoneID.zoneName
                    )
                do {
                    // Creates the parent directory when the caller named a path
                    // inside one that does not exist yet - a copy into a missing
                    // directory fails, and making them create it first would be
                    // a pointless extra step in every export flow.
                    try Self.prepareDestination(destination)
                    try Self.replaceFile(at: destination, withCopyOf: url)
                    settleResolve(destination.absoluteString)
                } catch {
                    let mapped = CloudSyncError.from(error)
                    settleReject(mapped.code, mapped.message, mapped.asNSError)
                }
            case let .failure(error):
                if let ckError = error as? CKError, ckError.code == .unknownItem {
                    settleResolve(nil)
                    return
                }
                let mapped = CloudSyncError.from(error)
                settleReject(mapped.code, mapped.message, mapped.asNSError)
            }
        }

        operation.fetchRecordsResultBlock = { [weak self, unowned operation] result in
            self?.untrackOperation(operation, recordName: recordName, fieldName: fieldName)
            if case let .failure(error) = result {
                // A per-record failure already resolved/rejected above; this
                // only fires for operation-level failures (e.g. the record
                // simply not existing surfaces here rather than per-record
                // on some CloudKit versions), so guard against double-resolving.
                if let ckError = error as? CKError, ckError.code == .unknownItem {
                    settleResolve(nil)
                    return
                }
                let mapped = CloudSyncError.from(error)
                settleReject(mapped.code, mapped.message, mapped.asNSError)
            }
        }

        guard replaceTrackedOperation(
            sizeOperation, with: operation, recordName: recordName, fieldName: fieldName
        ) else {
            // `ckCancelAsset` removed the size lookup while it ran.
            let error = CloudSyncError.coded(
                code: CloudSyncErrorCode.cancelled,
                message: "The CloudKit operation was cancelled.",
                info: [:]
            )
            settleReject(error.code, error.message, error.asNSError)
            return
        }
        database.add(operation)
    }

    /// Accepts both `file://` URLs and bare paths, since callers pass whichever
    /// their file-system library produced.
    static func fileURL(from uri: String) -> URL {
        guard uri.hasPrefix("file://") else { return URL(fileURLWithPath: uri) }
        if let url = URL(string: uri) { return url }
        // A file URL that was never percent-encoded, e.g. with a space in it.
        return URL(fileURLWithPath: String(uri.dropFirst("file://".count)))
    }

    // MARK: - iCloud Drive documents
    //
    // The ubiquity container's `Documents` directory: real files, in the user's
    // own iCloud Drive, visible in Files.app when the app declares
    // `NSUbiquitousContainers` with `NSUbiquitousContainerIsDocumentScopePublic`.
    //
    // Distinct from everything else in this file, and worth being clear about
    // why both exist. A `CKAsset` lives in the app's private CloudKit database:
    // the user cannot see it, open it, or hand it to another app. That is right
    // for an internal backup blob and wrong for an export the user asked for.
    // "Save my file where I can find it" is the single most common iCloud
    // request in mobile apps and no `CKRecord` API can answer it.

    /// The container root. Blocking - Apple documents this as slow enough that
    /// it must not be called on the main thread, so every caller here hops to a
    /// background queue first.
    ///
    /// No CKContainer involved, and safe without a declaration: passing nil asks
    /// for the first container in the app's ubiquity entitlements, and simply
    /// returns nil when there is none. The old `iCloud.<bundle id>` guess was
    /// worse than nil - it named a container the app may not have.
    private func ubiquityContainerURL() -> URL? {
        return FileManager.default.url(
            forUbiquityContainerIdentifier: Self.documentsContainerIdentifier()
        )
    }

    /// The container for iCloud Drive documents. Its own Info.plist key, because
    /// an app can have iCloud Documents without CloudKit - and declaring the
    /// CloudKit container there would let CloudKit calls build a CKContainer
    /// the app has no CloudKit service for.
    static func documentsContainerIdentifier() -> String? {
        if let configured = Bundle.main.object(
            forInfoDictionaryKey: "RNCloudSyncDocumentsContainerIdentifier"
        ) as? String, !configured.isEmpty {
            return configured
        }
        return declaredContainerIdentifier()
    }

    /// The user-visible subdirectory. Only `Documents` is ever exposed in
    /// Files.app; anything written beside it stays hidden from the user, which
    /// would defeat the point of this API.
    private func documentsURL() throws -> URL {
        guard let container = ubiquityContainerURL() else {
            throw CloudSyncError.coded(
                code: CloudSyncErrorCode.containerMisconfigured,
                message: "No iCloud Drive container is available. Check the iCloud capability, "
                    + "the iCloud Documents service, and that the user is signed in.",
                info: [:]
            )
        }
        let documents = container.appendingPathComponent("Documents", isDirectory: true)
        if !FileManager.default.fileExists(atPath: documents.path) {
            try FileManager.default.createDirectory(
                at: documents, withIntermediateDirectories: true
            )
        }
        return documents
    }

    /// A document name must be a single path component inside `Documents`.
    ///
    /// Names are appended to the container URL as-is, so `a/b`, `..` or
    /// `../../Library/x` reached outside the user-visible folder - into a
    /// subdirectory that does not exist (a confusing ERR_UNKNOWN), or out of
    /// `Documents` altogether. A `.x.icloud` name would collide with the
    /// placeholder naming this file relies on to detect undownloaded items.
    static func validateDocumentName(_ name: String) throws {
        let invalid = name.isEmpty
            || name == "." || name == ".."
            || name.contains("/") || name.contains("\u{0}")
            || (name.hasPrefix(".") && name.hasSuffix(".icloud"))
        guard !invalid else {
            throw CloudSyncError.coded(
                code: CloudSyncErrorCode.invalidKey,
                message: "'\(name)' is not a valid iCloud Drive document name. Use a single "
                    + "file name: non-empty, no '/', not '.' or '..'.",
                info: [:]
            )
        }
    }

    /// True when the device has a usable iCloud Drive container right now.
    @objc public func docIsAvailable(
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            resolve(self?.ubiquityContainerURL() != nil)
        }
    }

    /// Copies a local file into iCloud Drive under `name`, replacing whatever
    /// was there, and resolves the resulting iCloud path.
    ///
    /// Upload happens in the background, managed by the system: once the file is
    /// in the container, iOS syncs it whether or not the app is running. So a
    /// resolved promise means "handed to iCloud", not "in the cloud" - the same
    /// distinction `kvSync` carries, and callers are told so in the JS docs.
    @objc public func docSave(
        _ fileUri: String,
        name: String,
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            do {
                let source = Self.fileURL(from: fileUri)
                guard FileManager.default.fileExists(atPath: source.path) else {
                    throw CloudSyncError.coded(
                        code: CloudSyncErrorCode.unknown,
                        message: "No file at \(source.path)",
                        info: [:]
                    )
                }

                try Self.validateDocumentName(name)
                let destination = try self.documentsURL().appendingPathComponent(name)

                // Saving the in-container file back under its own name - the
                // natural "fetch, edit in place, save" flow, since `docFetch`
                // without a destination resolves exactly that path - used to
                // remove the destination (i.e. the source) and then fail the
                // copy, deleting the document from iCloud on every device.
                // The bytes are already where they belong.
                if Self.isSameFile(source, destination) {
                    resolve(destination.absoluteString)
                    return
                }

                // Coordinated, because iCloud Drive files are shared with the
                // system daemon and with other processes. An uncoordinated write
                // can be interleaved with a sync and produce a corrupt file.
                var coordinationError: NSError?
                var writeError: Error?
                NSFileCoordinator().coordinate(
                    writingItemAt: destination,
                    options: .forReplacing,
                    error: &coordinationError
                ) { url in
                    do {
                        // Never remove the old document first: that deletion syncs,
                        // so a copy that then fails loses it on every device.
                        try Self.replaceFile(at: url, withCopyOf: source)
                    } catch {
                        writeError = error
                    }
                }

                if let error = coordinationError ?? writeError { throw error }
                resolve(destination.absoluteString)
            } catch {
                let mapped = CloudSyncError.from(error)
                reject(mapped.code, mapped.message, mapped.asNSError)
            }
        }
    }

    /// Ensures `name` is downloaded locally and resolves its path, or nil when
    /// there is no such file.
    ///
    /// A file in iCloud Drive may exist as a placeholder with no local bytes -
    /// the user has it, this device does not. Reading it without downloading
    /// first yields an empty or missing file, which is the trap this method
    /// exists to close: it asks for the download, then waits for the status to
    /// become `.current` before answering.
    @objc public func docFetch(
        _ name: String,
        destinationUri: String?,
        timeoutMs: NSNumber,
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            do {
                try Self.validateDocumentName(name)
                let source = try self.documentsURL().appendingPathComponent(name)

                guard FileManager.default.fileExists(atPath: source.path)
                    || self.placeholderExists(for: source) else {
                    resolve(nil)
                    return
                }

                try FileManager.default.startDownloadingUbiquitousItem(at: source)
                self.awaitDownload(
                    of: source, name: name, timeoutMs: timeoutMs,
                    deadline: Date().addingTimeInterval(Self.fetchTimeoutSeconds(timeoutMs))
                ) { error in
                    do {
                        if let error = error { throw error }
                        resolve(try Self.copyOut(source, to: destinationUri).absoluteString)
                    } catch {
                        let mapped = CloudSyncError.from(error)
                        reject(mapped.code, mapped.message, mapped.asNSError)
                    }
                }
            } catch {
                let mapped = CloudSyncError.from(error)
                reject(mapped.code, mapped.message, mapped.asNSError)
            }
        }
    }

    /// Calls back once `source` is on this device, or with an error at `deadline`.
    ///
    /// Polled rather than driven by NSMetadataQuery: a query needs a live run
    /// loop, and this is deliberately callable from a background queue. The cost
    /// is that progress is not reported byte by byte - see the JS docs, which say
    /// so rather than inventing a number. Each look is scheduled separately, so a
    /// long download does not hold a thread of the shared pool while it waits.
    private func awaitDownload(
        of source: URL, name: String, timeoutMs: NSNumber, deadline: Date,
        completion: @escaping (Error?) -> Void
    ) {
        if isDownloaded(source) {
            completion(nil)
            return
        }
        if Date() >= deadline {
            completion(CloudSyncError.coded(
                code: CloudSyncErrorCode.timeout,
                message: "'\(name)' did not finish downloading from iCloud Drive in "
                    + "\(Int(Self.fetchTimeoutSeconds(timeoutMs) * 1000))ms. It is still downloading in the "
                    + "background; try again shortly.",
                info: [:]
            ))
            return
        }
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 0.25) {
            self.awaitDownload(
                of: source, name: name, timeoutMs: timeoutMs, deadline: deadline, completion: completion
            )
        }
    }

    /// Copies a document out of the container when the caller named a
    /// destination, so they get a file the system will not later evict.
    private static func copyOut(_ source: URL, to destinationUri: String?) throws -> URL {
        guard let destinationUri = destinationUri else { return source }
        let destination = fileURL(from: destinationUri)
        // Naming the in-container file itself as the destination would otherwise
        // replace an iCloud document with a copy of itself.
        if isSameFile(source, destination) { return source }
        // Same as `ckFetchAsset`: creates a missing parent, and never replaces a
        // directory standing at the destination.
        try prepareDestination(destination)

        var coordinationError: NSError?
        var copyError: Error?
        NSFileCoordinator().coordinate(
            readingItemAt: source, options: [], error: &coordinationError
        ) { url in
            do {
                try replaceFile(at: destination, withCopyOf: url)
            } catch {
                copyError = error
            }
        }
        if let error = coordinationError ?? copyError { throw error }
        return destination
    }

    /// Default and ceiling for `docFetch`'s wait, in milliseconds.
    static let defaultFetchTimeoutMs = 60_000.0
    static let maxFetchTimeoutMs = 60.0 * 60 * 1000

    /// A NaN timeout never compares past the deadline, so it would poll forever.
    /// Clamped to an hour, NaN reads as the default.
    static func fetchTimeoutSeconds(_ timeoutMs: NSNumber) -> TimeInterval {
        let value = timeoutMs.doubleValue
        guard !value.isNaN else { return defaultFetchTimeoutMs / 1000 }
        return min(max(value, 0), maxFetchTimeoutMs) / 1000
    }

    /// True when both URLs name the same file on disk, after resolving symlinks
    /// and `..`. Falls back to comparing standardized paths when either side
    /// does not exist yet.
    static func isSameFile(_ a: URL, _ b: URL) -> Bool {
        let left = a.standardizedFileURL.resolvingSymlinksInPath()
        let right = b.standardizedFileURL.resolvingSymlinksInPath()
        if left.path == right.path { return true }
        guard let leftID = try? left.resourceValues(forKeys: [.fileResourceIdentifierKey])
                .fileResourceIdentifier,
              let rightID = try? right.resourceValues(forKeys: [.fileResourceIdentifierKey])
                .fileResourceIdentifier else { return false }
        return leftID.isEqual(rightID)
    }

    /// Whether the local copy is current, i.e. safe to read.
    private func isDownloaded(_ url: URL) -> Bool {
        // A URL remembers the values it has been asked for, and forgets them only
        // when the main run loop turns. Off the main thread the first "not yet"
        // would be repeated until the timeout.
        var url = url
        url.removeAllCachedResourceValues()
        let values = try? url.resourceValues(forKeys: [.ubiquitousItemDownloadingStatusKey])
        guard let status = values?.ubiquitousItemDownloadingStatus else {
            // Not a ubiquitous item at all - a plain local file, already usable.
            return FileManager.default.fileExists(atPath: url.path)
        }
        return status == .current
    }

    /// A not-yet-downloaded item is on disk as a hidden `.name.icloud` stub, so
    /// "the file does not exist" and "the file exists but is not here yet" have
    /// to be told apart before reporting an absence.
    private func placeholderExists(for url: URL) -> Bool {
        let placeholder = url
            .deletingLastPathComponent()
            .appendingPathComponent(".\(url.lastPathComponent).icloud")
        return FileManager.default.fileExists(atPath: placeholder.path)
    }

    /// Everything in the app's iCloud Drive folder, including items that exist
    /// in the account but have no local copy on this device yet.
    @objc public func docList(
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            do {
                let documents = try self.documentsURL()
                let entries = try FileManager.default.contentsOfDirectory(
                    at: documents,
                    includingPropertiesForKeys: [
                        .fileSizeKey,
                        .ubiquitousItemDownloadingStatusKey,
                        .ubiquitousItemIsDownloadingKey,
                    ],
                    options: []
                )

                var seen = Set<String>()
                var result: [[String: Any]] = []

                for url in entries {
                    // Fold the hidden placeholder back onto the name it stands
                    // for, so a caller sees one entry per file rather than two
                    // and never sees a `.icloud` name it cannot ask for.
                    let name = Self.displayName(for: url)
                    if seen.contains(name) { continue }
                    seen.insert(name)

                    // Ask about the item, not the `.name.icloud` stub. The stub
                    // is a plain local file: it carries no downloading status,
                    // so a not-yet-downloaded file was reported as
                    // `isDownloaded: true` with the stub's own size. The
                    // ubiquitous-item keys resolve on the logical URL even
                    // while only the stub is on disk.
                    let isPlaceholder = url.lastPathComponent != name
                    let itemURL = documents.appendingPathComponent(name)
                    let itemValues = try? itemURL.resourceValues(forKeys: [
                        .fileSizeKey,
                        .ubiquitousItemDownloadingStatusKey,
                        .ubiquitousItemIsDownloadingKey,
                    ])
                    let status = itemValues?.ubiquitousItemDownloadingStatus
                    let isDownloaded = status.map { $0 == .current } ?? !isPlaceholder
                    result.append([
                        "name": name,
                        "sizeBytes": itemValues?.fileSize ?? 0,
                        "isDownloaded": isDownloaded,
                        "isDownloading": itemValues?.ubiquitousItemIsDownloading ?? false,
                    ])
                }

                resolve(result)
            } catch {
                let mapped = CloudSyncError.from(error)
                reject(mapped.code, mapped.message, mapped.asNSError)
            }
        }
    }

    /// `.Report.pdf.icloud` -> `Report.pdf`; anything else unchanged.
    static func displayName(for url: URL) -> String {
        let last = url.lastPathComponent
        guard last.hasPrefix("."), last.hasSuffix(".icloud") else { return last }
        return String(last.dropFirst().dropLast(".icloud".count))
    }

    /// Deletes a file from iCloud Drive, on every device.
    @objc public func docRemove(
        _ name: String,
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            do {
                try Self.validateDocumentName(name)
                let target = try self.documentsURL().appendingPathComponent(name)
                let hasLocalItem = FileManager.default.fileExists(atPath: target.path)
                guard hasLocalItem || self.placeholderExists(for: target) else {
                    // Already gone is the end state the caller asked for.
                    resolve(false)
                    return
                }

                var coordinationError: NSError?
                var removeError: Error?
                NSFileCoordinator().coordinate(
                    writingItemAt: target, options: .forDeleting, error: &coordinationError
                ) { url in
                    do {
                        if FileManager.default.fileExists(atPath: url.path) {
                            try FileManager.default.removeItem(at: url)
                        } else {
                            // Not downloaded on this device (iOS 16 and
                            // earlier): only the `.name.icloud` stub is on disk,
                            // so removing the logical path failed with "no such
                            // file". The stub stands for the item, and deleting
                            // it deletes the item from the account.
                            let stub = url.deletingLastPathComponent()
                                .appendingPathComponent(".\(url.lastPathComponent).icloud")
                            try FileManager.default.removeItem(at: stub)
                        }
                    } catch {
                        removeError = error
                    }
                }
                if let error = coordinationError ?? removeError { throw error }

                resolve(true)
            } catch {
                let mapped = CloudSyncError.from(error)
                reject(mapped.code, mapped.message, mapped.asNSError)
            }
        }
    }

    @objc public func ckListZones(
        resolve: @escaping (Any?) -> Void,
        reject: @escaping (String, String, NSError?) -> Void
    ) {
        do {
            let database = try requireDatabase()
            database.fetchAllRecordZones { zones, error in
                if let error = error {
                    let mapped = CloudSyncError.from(error)
                    reject(mapped.code, mapped.message, mapped.asNSError)
                    return
                }
                resolve((zones ?? []).map { $0.zoneID.zoneName })
            }
        } catch {
            let mapped = CloudSyncError.from(error)
            reject(mapped.code, mapped.message, mapped.asNSError)
        }
    }
}
