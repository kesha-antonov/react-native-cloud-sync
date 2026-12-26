// Tests ios/ZoneFeeds.swift against a small CloudKit made here.
// Compiled together with it and run by scripts/check-zone-feeds.sh.
import CryptoKit
import Foundation

/// The one thing ZoneFeeds.swift takes from the rest of the module.
enum CloudSyncImpl {
    static func digest(_ data: Data) -> String {
        return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
}

// MARK: - The server

struct Refusal: Error, Equatable {
    let reason: String
}

/// The zone of each account, as CloudKit keeps it: every record that was ever
/// there, with the moment of its last change.
final class Server {
    private struct Record {
        let name: NSString
        var type: String?
        var isGone = false
        var changedAt: Int
    }

    private struct Zone {
        /// Tells a zone from the one that was there before it.
        let madeAt: Int
        var records: [Record] = []
    }

    private let lock = NSLock()
    private var zones: [String: Zone] = [:]
    private var clock = 0
    private var account: String? = "alice"
    private var asked: [String] = []
    private var refuse: ((Data?) -> ZoneFeeds.Failure?)?
    private var onItsWay: (() -> Void)?

    let pageSize: Int

    init(pageSize: Int = 100) {
        self.pageSize = pageSize
    }

    private func locked<T>(_ body: () -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return body()
    }

    var signedIn: String? {
        get { locked { account } }
        set { locked { account = newValue } }
    }

    /// Refuses the requests this gives a failure for, by the point they go on from.
    func refuse(_ how: ((Data?) -> ZoneFeeds.Failure?)?) {
        locked { refuse = how }
    }

    /// Runs once an answer has been made and before it arrives, for each of them.
    func whileOnItsWay(_ what: (() -> Void)?) {
        locked { onItsWay = what }
    }

    func save(_ names: [String], type: String? = "KVBlob") {
        locked {
            clock += 1
            var zone = zones[account!] ?? Zone(madeAt: clock)
            var places: [NSString: Int] = [:]
            for (place, record) in zone.records.enumerated() { places[record.name] = place }
            for name in names.map({ $0 as NSString }) {
                clock += 1
                let record = Record(name: name, type: type, changedAt: clock)
                if let place = places[name] {
                    zone.records[place] = record
                } else {
                    places[name] = zone.records.count
                    zone.records.append(record)
                }
            }
            zones[account!] = zone
        }
    }

    func remove(_ names: [String]) {
        locked {
            guard var zone = zones[account!] else { return }
            let names = Set(names.map { $0 as NSString })
            for place in zone.records.indices
            where names.contains(zone.records[place].name) && !zone.records[place].isGone {
                clock += 1
                zone.records[place].isGone = true
                zone.records[place].changedAt = clock
            }
            zones[account!] = zone
        }
    }

    func removeZone() {
        locked { zones[account!] = nil }
    }

    /// What a listing has to give.
    func names(ofType type: String) -> Set<NSString> {
        return locked {
            let records = account.flatMap { zones[$0]?.records } ?? []
            return Set(records.filter { !$0.isGone && ($0.type == nil || $0.type == type) }.map { $0.name })
        }
    }

    /// The points that were asked for while `body` ran, "start" for none.
    func requests(during body: () -> Void) -> [String] {
        locked { asked = [] }
        body()
        return locked { asked }
    }

    var zone: ZoneFeeds.Zone {
        return ZoneFeeds.Zone(container: "iCloud.test", name: "Zone", readPage: { point, completion in
            DispatchQueue.global().async {
                let answer = self.locked { self.page(after: point) }
                self.locked { self.onItsWay }?()
                completion(answer)
            }
        })
    }

    private func page(after point: Data?) -> Result<ZoneFeed.Page, ZoneFeeds.Failure> {
        let point = point.map { String(decoding: $0, as: UTF8.self) }
        asked.append(point ?? "start")
        if let failure = refuse?(point.map { Data($0.utf8) }) { return .failure(failure) }
        guard let account = account else { return .failure(.other(Refusal(reason: "nobody is signed in"))) }
        guard let zone = zones[account] else { return .failure(.noZone) }

        var from = 0
        if let parts = point?.split(separator: ":") {
            guard parts[0] == account, Int(parts[1]) == zone.madeAt else {
                return .failure(.badPoint(Refusal(reason: "expired")))
            }
            from = Int(parts[2])!
        }
        let news = zone.records.filter { $0.changedAt > from }.sorted { $0.changedAt < $1.changedAt }
        let page = news.prefix(pageSize)
        return .success(ZoneFeed.Page(
            changes: page.map { $0.isGone ? .removed($0.name) : .saved($0.name, type: $0.type) },
            point: Data("\(account):\(zone.madeAt):\(page.last?.changedAt ?? from)".utf8),
            moreComing: news.count > page.count
        ))
    }
}

// MARK: - Helpers

let folder = FileManager.default.temporaryDirectory.appendingPathComponent("zone-feeds-\(UUID().uuidString)")
var passed = 0
var failed = 0

func check(_ what: String, _ isTrue: Bool, _ detail: @autoclosure () -> String = "") {
    if isTrue {
        passed += 1
    } else {
        failed += 1
        print("  FAILED  \(what)  \(detail())")
    }
}

/// One launch of the app.
func launch(_ server: Server, build: String = "1", folder: URL? = folder) -> ZoneFeeds {
    return ZoneFeeds(folder: folder, build: build, identity: { server.signedIn })
}

func result(_ feeds: ZoneFeeds, _ server: Server, _ type: String = "KVBlob") -> Result<[NSString], Error> {
    let done = DispatchSemaphore(value: 0)
    var answer: Result<[NSString], Error>?
    feeds.list(type, in: server.zone) {
        answer = $0
        done.signal()
    }
    guard done.wait(timeout: .now() + 20) == .success, let answer = answer else {
        print("  FAILED  a listing did not end")
        exit(1)
    }
    return answer
}

func list(_ feeds: ZoneFeeds, _ server: Server, _ type: String = "KVBlob") -> [String] {
    switch result(feeds, server, type) {
    case let .success(names): return names.map { $0 as String }
    case let .failure(error): return ["failed: \(error)"]
    }
}

func refusal(_ feeds: ZoneFeeds, _ server: Server) -> Refusal? {
    guard case let .failure(error) = result(feeds, server) else { return nil }
    return error as? Refusal
}

func files() -> [String] {
    return (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? []
}

func forgetFiles() {
    try? FileManager.default.removeItem(at: folder)
}

func keys(_ prefix: String, _ count: Int) -> [String] {
    return (0..<count).map { "\(prefix)\($0)" }
}

/// By code unit, which is how CloudKit tells names apart. `String` takes two
/// spellings of an accented letter for the same.
func units(_ names: [String]) -> Set<[UInt16]> {
    return Set(names.map { Array($0.utf16) })
}

let composed = "\u{e9}"
let decomposed = "e\u{301}"

// MARK: - What is listed

func testListing() {
    let server = Server()
    let feeds = launch(server, folder: nil)
    check("a zone that is not there is empty", list(feeds, server) == [])

    server.save(["b", "a", "c"])
    check("names come in the order they were saved", list(feeds, server) == ["b", "a", "c"])
    server.remove(["a"])
    check("a removed record is not listed", list(feeds, server) == ["b", "c"])
    server.save(["a"])
    check("one that is back is listed once", list(feeds, server).sorted() == ["a", "b", "c"])

    let asked = server.requests { _ = list(feeds, server) }
    check("with nothing new it takes one request", asked.count == 1 && asked[0] != "start", "\(asked)")

    server.save(["secret"], type: "EncryptedKVBlob")
    check("only the type asked for is listed", !list(feeds, server).contains("secret"))
    check("and the other one by itself", list(feeds, server, "EncryptedKVBlob") == ["secret"])
    server.save(["odd"], type: nil)
    check("a record of unknown type is in every listing",
          list(feeds, server).contains("odd") && list(feeds, server, "EncryptedKVBlob").contains("odd"))
    server.save(["a"], type: "EncryptedKVBlob")
    check("a name can change its type",
          !list(feeds, server).contains("a") && list(feeds, server, "EncryptedKVBlob").contains("a"))

    server.save([composed, decomposed])
    check("two spellings of a letter are two names",
          units(list(feeds, server)).isSuperset(of: units([composed, decomposed])))
}

func testZonesThatGo() {
    let server = Server()
    let feeds = launch(server, folder: nil)
    server.save(keys("k", 250))
    check("a listing goes through all pages", list(feeds, server).count == 250)
    server.removeZone()
    check("a zone that was removed is empty", list(feeds, server) == [])
    server.save(["new"])
    check("one that was made again has its own records only", list(feeds, server) == ["new"])

    server.save(keys("k", 250))
    _ = list(feeds, server)
    server.removeZone()
    server.save(["other"])
    let asked = server.requests {
        check("removed and made again between two listings", list(feeds, server) == ["other"])
    }
    check("which is read from the beginning", asked.count == 2 && asked[1] == "start", "\(asked)")
}

func testFailures() {
    let server = Server()
    let feeds = launch(server, folder: nil)
    server.save(keys("k", 150))
    _ = list(feeds, server)

    server.refuse { _ in .other(Refusal(reason: "offline")) }
    check("a failure reaches the caller", refusal(feeds, server)?.reason == "offline")
    server.refuse(nil)
    let asked = server.requests { check("and costs nothing that was read", list(feeds, server).count == 150) }
    check("so the next listing goes on from there", asked.count == 1 && asked[0] != "start", "\(asked)")

    server.refuse { $0 == nil ? nil : .badPoint(Refusal(reason: "no point is good")) }
    let tries = server.requests {
        check("a server that takes no point", refusal(feeds, server)?.reason == "no point is good")
    }
    check("is asked for the beginning once", tries.filter { $0 == "start" }.count == 1, "\(tries)")
    server.refuse(nil)
    check("and the listing after that is right", list(feeds, server).count == 150)
}

func testAccounts() {
    let server = Server()
    let feeds = launch(server)
    server.save(keys("alice", 300))
    _ = list(feeds, server)
    check("many names are kept on disk", files().count == 1)

    server.signedIn = "bob"
    server.save(["bobs"])
    var asked = server.requests {
        check("another user gets their own names, told or not", list(feeds, server) == ["bobs"])
    }
    check("and nothing is asked with a point of the one before", asked == ["start"], "\(asked)")
    server.signedIn = "alice"
    asked = server.requests { check("the first one is back", list(feeds, server).count == 300) }
    check("which starts over", asked.first == "start", "\(asked)")
    feeds.forget()
    // A listing that needs no file comes after it, so the file is dealt with by then.
    _ = list(feeds, server, "none")
    feeds.forget()
    let done = DispatchSemaphore(value: 0)
    let nowhere = ZoneFeeds.Zone(container: "", name: "", readPage: { $1(.failure(.noZone)) })
    feeds.list("", in: nowhere) { _ in done.signal() }
    done.wait()
    check("forgetting removes the files", files().isEmpty)

    // While the last page of three is on its way.
    var answers = 0
    server.whileOnItsWay {
        answers += 1
        if answers == 3 { server.signedIn = "bob" }
    }
    check("a switch during a listing", list(feeds, server) == ["bobs"])
    server.signedIn = "alice"
    feeds.forget()
    answers = 0
    server.whileOnItsWay {
        answers += 1
        if answers == 3 { feeds.forget() }
    }
    asked = server.requests { check("told to forget during a listing", list(feeds, server).count == 300) }
    check("which starts over then", asked.filter { $0 == "start" }.count == 2, "\(asked)")
    server.whileOnItsWay(nil)

    server.signedIn = nil
    check("nobody signed in is an error, not an empty zone", refusal(feeds, server) != nil)
    forgetFiles()
}

func testFiles() throws {
    let server = Server()
    server.save(keys("k", ZoneFeeds.worthSaving - 1))
    _ = list(launch(server), server)
    check("a few names write no file", files().isEmpty)

    server.save(["odd"], type: nil)
    server.save(["secret"], type: "EncryptedKVBlob")
    _ = list(launch(server), server)
    let asked = server.requests {
        check("the next launch lists the same", Set(list(launch(server), server)).count == ZoneFeeds.worthSaving)
    }
    check("and goes on from the file", asked.count == 1 && asked[0] != "start", "\(asked)")
    check("which has the types", Set(list(launch(server), server, "EncryptedKVBlob")) == ["odd", "secret"])

    server.save(["since", composed, decomposed] + keys("more", ZoneFeeds.worthSaving))
    server.remove(["k0"])
    let wanted = units(server.names(ofType: "KVBlob").map { $0 as String })
    check("what came since is added", units(list(launch(server), server)) == wanted)
    check("and kept in turn", units(list(launch(server), server)) == wanted)

    let updated = server.requests { check("after an update", list(launch(server, build: "2"), server).count == wanted.count) }
    check("it starts over", updated.first == "start", "\(updated)")

    // So that the file is one the next launch would go on from, but for the user.
    _ = list(launch(server), server)
    server.signedIn = "bob"
    server.save(["bobs"])
    let switched = server.requests { check("another user at the next launch", list(launch(server), server) == ["bobs"]) }
    check("does not go on from the file", switched == ["start"], "\(switched)")
    check("and does not leave it behind", files().isEmpty)
    server.save(keys("bobs", ZoneFeeds.worthSaving))
    _ = list(launch(server), server)
    check("a zone with a file", files().count == 1)
    server.removeZone()
    check("that is removed", list(launch(server), server) == [])
    check("takes the file with it", files().isEmpty)

    server.signedIn = "alice"
    _ = list(launch(server), server)
    let file = folder.appendingPathComponent(files()[0])
    let good = try Data(contentsOf: file)
    let foreign = try PropertyListSerialization.data(
        fromPropertyList: ["mark": 5, "names": ["x"]], format: .binary, options: 0
    )
    for (what, bytes) in [
        ("empty", Data()), ("cut off", good.prefix(good.count / 2)), ("not a list", Data("noise".utf8)), ("foreign", foreign),
    ] {
        try bytes.write(to: file)
        check("a file that is \(what)", units(list(launch(server), server)) == wanted)
    }

    forgetFiles()
    let anonymous = ZoneFeeds(folder: folder, build: "1", identity: { nil })
    check("when nobody can say who it is, it lists", units(list(anonymous, server)) == wanted)
    let more = server.requests { _ = list(anonymous, server) }
    check("keeps the names in memory", more.count == 1 && more[0] != "start", "\(more)")
    check("and none on disk", files().isEmpty)
}

func testSeveralAtOnce() {
    let server = Server()
    let feeds = launch(server, folder: nil)
    server.save(keys("k", 50))
    server.whileOnItsWay { usleep(20_000) }
    let group = DispatchGroup()
    let asked = server.requests {
        for turn in 0..<20 {
            let type = turn % 2 == 0 ? "KVBlob" : "EncryptedKVBlob"
            group.enter()
            feeds.list(type, in: server.zone) { answer in
                check("listing \(turn) of 20", (try? answer.get().count) == (turn % 2 == 0 ? 50 : 0))
                group.leave()
            }
        }
        group.wait()
    }
    check("20 listings at once share two requests", asked.count <= 2, "\(asked.count)")

    group.enter()
    feeds.list("KVBlob", in: server.zone) { _ in group.leave() }
    usleep(5_000)
    server.save(["late"])
    check("one asked for after a save has it", list(feeds, server).contains("late"))
    group.wait()
}

// MARK: - At random

/// The same numbers for the same seed, so that a failure can be looked at again.
struct Seeded: RandomNumberGenerator {
    var state: UInt64

    mutating func next() -> UInt64 {
        state &+= 0x9e37_79b9_7f4a_7c15
        var z = state
        z = (z ^ (z >> 30)) &* 0xbf58_476d_1ce4_e5b9
        z = (z ^ (z >> 27)) &* 0x94d0_49bb_1331_11eb
        return z ^ (z >> 31)
    }
}

func testAtRandom(seed: UInt64) {
    var random = Seeded(state: seed)
    func pick(_ count: Int) -> Int { return Int.random(in: 0..<count, using: &random) }
    func someNames(_ most: Int) -> [String] { return (0...pick(most)).map { _ in "n\(pick(400))" } }

    forgetFiles()
    let server = Server(pageSize: [3, 40, 100, 700][pick(4)])
    var build = 1
    var feeds = launch(server, build: "\(build)")
    for step in 0..<120 {
        switch pick(24) {
        case 0..<8:
            server.save(someNames(40), type: ["KVBlob", "KVBlob", "EncryptedKVBlob"][pick(3)])
        case 8..<13:
            server.remove(someNames(60))
        case 13:
            server.removeZone()
        case 14:
            server.signedIn = server.signedIn == "alice" ? "bob" : "alice"
            if pick(2) == 0 { feeds.forget() }
        case 15:
            feeds = launch(server, build: "\(build)")
        case 16:
            build += 1
            feeds = launch(server, build: "\(build)")
        case 17:
            server.save(keys("bulk", 260))
        case 18:
            var left = 1 + pick(2)
            let isPoint = pick(2) == 0
            server.refuse { _ in
                guard left > 0 else { return nil }
                left -= 1
                let refusal = Refusal(reason: "at random")
                return isPoint ? .badPoint(refusal) : .other(refusal)
            }
            _ = result(feeds, server)
            server.refuse(nil)
        default:
            let type = ["KVBlob", "EncryptedKVBlob"][pick(2)]
            let listed = list(feeds, server, type).map { $0 as NSString }
            let there = server.names(ofType: type)
            check("seed \(seed), step \(step)", Set(listed) == there && listed.count == there.count,
                  "\(listed.count) listed, \(there.count) there")
        }
    }
}

testListing()
testZonesThatGo()
testFailures()
testAccounts()
try testFiles()
testSeveralAtOnce()
// Other seeds: scripts/check-zone-feeds.sh <first> <how many>
let arguments = CommandLine.arguments.dropFirst().compactMap { UInt64($0) }
let first = arguments.first ?? 1
for seed in first..<first + (arguments.dropFirst().first ?? 40) { testAtRandom(seed: seed) }
forgetFiles()

print("\(passed) checks passed, \(failed) failed")
exit(failed == 0 ? 0 : 1)
