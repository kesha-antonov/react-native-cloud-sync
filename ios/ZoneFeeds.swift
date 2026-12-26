import Foundation

/// What the change feed of a zone has listed, and the point it was read up to.
///
/// Record names are kept as `NSString`, for the reason given at `RecordBatch`.
struct ZoneFeed {
    enum Change {
        /// The record is there. Without a type when CloudKit named it but did
        /// not hand it over.
        case saved(NSString, type: String?)
        case removed(NSString)
    }

    /// One answer of the server.
    struct Page {
        let changes: [Change]
        let point: Data
        let moreComing: Bool
    }

    /// CloudKit's own mark of how far the feed has been read. Nil before the first answer.
    private(set) var point: Data?
    /// Changes that are not in the file yet. See `ZoneFeeds.worthSaving`.
    private(set) var unsaved = 0
    /// Names in the order they first came. May have one that has been removed
    /// since, and one that came back twice.
    private var order: [NSString] = []
    /// The type of every record that is there. Empty when it is not known.
    private var types: [NSString: String] = [:]

    init() {}

    mutating func take(_ page: Page) {
        for change in page.changes {
            switch change {
            case let .saved(name, type):
                if types.updateValue(type ?? types[name] ?? "", forKey: name) == nil { order.append(name) }
            case let .removed(name):
                types.removeValue(forKey: name)
            }
        }
        unsaved += page.changes.count
        point = page.point
    }

    /// The names that are there, each once.
    private func present() -> [NSString] {
        var listed = Set<NSString>()
        return order.filter { types[$0] != nil && listed.insert($0).inserted }
    }

    /// A record whose type is not known counts for every type: leaving it out
    /// would tell `migrate()` that there was nothing to copy.
    func names(ofType recordType: String) -> [NSString] {
        return present().filter { types[$0] == recordType || types[$0] == "" }
    }

    /// Drops the names of removed records once they outnumber the others.
    mutating func tidy() {
        if order.count > types.count * 2 + 64 { order = present() }
    }

    // MARK: - File

    /// Reads what `archived` wrote under the same `mark`. Nil for anything else.
    init?(archive: Data, mark: String) {
        guard let saved = try? PropertyListSerialization.propertyList(from: archive, format: nil) as? [String: Any],
              saved["mark"] as? String == mark,
              let point = saved["point"] as? Data,
              let names = saved["names"] as? [String: [NSString]]
        else { return nil }
        self.point = point
        for (type, names) in names {
            order += names
            for name in names { types[name] = type }
        }
    }

    /// `mark` says whose feed it is and what it is good for.
    mutating func archived(mark: String) -> Data? {
        guard let point = point else { return nil }
        unsaved = 0
        let names = Dictionary(grouping: present()) { types[$0] ?? "" }
        return try? PropertyListSerialization.data(
            fromPropertyList: ["mark": mark, "point": point, "names": names], format: .binary, options: 0
        )
    }
}

/// Lists the records of a zone from its change feed.
///
/// A query would need an index that every app has to add in the CloudKit
/// Console first, and it is answered from that index, which can be behind the
/// last saves. The feed needs nothing set up and knows of every save. But it is
/// the history of the zone and goes through all that was ever removed as well,
/// so it takes longer the more keys have come and gone.
///
/// So what it has listed is kept, together with the point it was read up to,
/// and a listing asks only for what has changed since: one request, however
/// large the zone is. That CloudKit notices a point from before a zone was
/// removed and made again was tried on a device. It answers that the point has
/// expired, and the feed is read from its beginning.
final class ZoneFeeds {
    enum Failure: Error {
        /// The zone is not there: nobody has saved to it, or it was removed.
        case noZone
        /// The server cannot go on from the point it was given.
        case badPoint(Error)
        case other(Error)
    }

    struct Zone {
        let container: String
        let name: String
        /// Asks the server for one page of the feed, from a point on or from its beginning.
        let readPage: (Data?, @escaping (Result<ZoneFeed.Page, Failure>) -> Void) -> Void

        fileprivate var id: String { "\(container)/\(name)" }
    }

    /// Who a feed was read for: the iCloud account by the device's own record,
    /// and how often `forget` had been called.
    private struct Owner: Equatable {
        let identity: String?
        let epoch: Int
    }

    private struct Request {
        let recordType: String
        let completion: (Result<[NSString], Error>) -> Void
    }

    /// How many changes make it worth writing the file. Fewer are read again
    /// after the next launch, in the one request that listing makes anyway. So
    /// an app with few keys never writes one.
    static let worthSaving = 200

    private let identity: () -> String?
    private let folder: URL?
    private let build: String

    /// Everything below is used on this queue only.
    private let queue = DispatchQueue(label: "RNCloudSync.feeds", qos: .userInitiated)
    private var feeds: [String: (owner: Owner, feed: ZoneFeed)] = [:]
    private var requests: [String: [Request]] = [:]
    private var reading = Set<String>()
    private var epoch = 0

    /// `identity` tells the signed-in account. `build` is different for every
    /// installed version of the app: an update may come with another CloudKit
    /// environment, whose zones have a history of their own.
    init(folder: URL?, build: String, identity: @escaping () -> String?) {
        self.folder = folder
        self.build = build
        self.identity = identity
    }

    func list(
        _ recordType: String, in zone: Zone, completion: @escaping (Result<[NSString], Error>) -> Void
    ) {
        queue.async {
            self.requests[zone.id, default: []].append(Request(recordType: recordType, completion: completion))
            // One reading of a zone at a time. A listing asked for while one
            // runs gets the next one, which starts after it was asked for, so
            // it cannot miss a save that was finished before the call.
            if self.reading.insert(zone.id).inserted { self.read(zone) }
        }
    }

    /// Forgets all that was listed: another account may be signed in.
    func forget() {
        queue.async {
            self.epoch += 1
            self.feeds.removeAll()
            if let folder = self.folder { try? FileManager.default.removeItem(at: folder) }
        }
    }

    // MARK: - Reading

    /// Reads the feed for everybody who waits for this zone, and then for
    /// whoever has asked in the meantime.
    private func read(_ zone: Zone) {
        guard let waiting = requests.removeValue(forKey: zone.id) else {
            reading.remove(zone.id)
            return
        }
        let owner = Owner(identity: identity(), epoch: epoch)

        func finish(_ answer: (Request) -> Result<[NSString], Error>) {
            for request in waiting { request.completion(answer(request)) }
            read(zone)
        }

        func goOn(from feed: ZoneFeed, mayStartOver: Bool) {
            zone.readPage(feed.point) { result in
                self.queue.async {
                    switch result {
                    case let .success(page):
                        var feed = feed
                        feed.take(page)
                        if page.moreComing {
                            goOn(from: feed, mayStartOver: mayStartOver)
                            return
                        }
                        // Another account in the meantime: part of this is the
                        // previous user's and must be in no listing of the new one.
                        guard owner == Owner(identity: self.identity(), epoch: self.epoch) else {
                            self.requests[zone.id, default: []].insert(contentsOf: waiting, at: 0)
                            self.read(zone)
                            return
                        }
                        self.keep(feed, of: zone, for: owner)
                        finish { .success(feed.names(ofType: $0.recordType)) }
                    case .failure(.noZone):
                        self.drop(zone)
                        finish { _ in .success([]) }
                    case .failure(.badPoint) where feed.point != nil && mayStartOver:
                        self.drop(zone)
                        goOn(from: ZoneFeed(), mayStartOver: false)
                    case let .failure(.badPoint(error)), let .failure(.other(error)):
                        finish { _ in .failure(error) }
                    }
                }
            }
        }

        goOn(from: kept(zone, for: owner), mayStartOver: true)
    }

    // MARK: - Keeping

    private func kept(_ zone: Zone, for owner: Owner) -> ZoneFeed {
        if let known = feeds[zone.id] { return known.owner == owner ? known.feed : ZoneFeed() }
        guard let mark = mark(of: zone, for: owner), let file = file(of: zone),
              let archive = try? Data(contentsOf: file)
        else { return ZoneFeed() }
        if let feed = ZoneFeed(archive: archive, mark: mark) { return feed }
        // Somebody else's, or of an earlier version of the app.
        try? FileManager.default.removeItem(at: file)
        return ZoneFeed()
    }

    private func keep(_ feed: ZoneFeed, of zone: Zone, for owner: Owner) {
        var feed = feed
        feed.tidy()
        if feed.unsaved >= Self.worthSaving, let mark = mark(of: zone, for: owner), let file = file(of: zone),
           let archive = feed.archived(mark: mark) {
            try? FileManager.default.createDirectory(
                at: file.deletingLastPathComponent(), withIntermediateDirectories: true
            )
            try? archive.write(to: file, options: .atomic)
        }
        feeds[zone.id] = (owner: owner, feed: feed)
    }

    private func drop(_ zone: Zone) {
        feeds.removeValue(forKey: zone.id)
        if let file = file(of: zone) { try? FileManager.default.removeItem(at: file) }
    }

    /// Nil when the device does not say who is signed in: a file could not be
    /// told from another user's then.
    private func mark(of zone: Zone, for owner: Owner) -> String? {
        guard let identity = owner.identity else { return nil }
        return ["1", identity, build, zone.id].joined(separator: "\n")
    }

    private func file(of zone: Zone) -> URL? {
        return folder?.appendingPathComponent(CloudSyncImpl.digest(Data(zone.id.utf8)))
    }
}
