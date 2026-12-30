// Shared by the app and the widget: models, local storage (App Group) and the server API.
import Foundation
import Network
import UIKit

enum DT {
    /// App Group shared with the widget. Set in project.yml (APP_GROUP_ID).
    static let appGroup: String =
        (Bundle.main.object(forInfoDictionaryKey: "DTAppGroup") as? String) ?? "group.com.testscenario.devicetrack.ios"
    static var defaults: UserDefaults { UserDefaults(suiteName: appGroup) ?? .standard }

    /// e.g. "iPhone15,2" or "iPad13,4"
    static let model: String = {
        if let simulated = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] { return simulated }
        var info = utsname()
        uname(&info)
        return withUnsafeBytes(of: &info.machine) { raw in
            String(decoding: raw.prefix { $0 != 0 }, as: UTF8.self)
        }
    }()
    /// "iPhone" or "iPad", for the texts.
    static let kind = model.hasPrefix("iPad") ? "iPad" : "iPhone"
}

/// Longest text per field: the same numbers as the server (server/src/limits.js).
enum DTLimits {
    static let person = 40
    static let device = 60
    static let project = 30
    static let other = 200

    /// Letters in any language, numbers, spaces and . ' ( ) - but no emoji or symbols. Same rule as the server.
    static func validName(_ s: String) -> Bool {
        let allowed = CharacterSet.letters.union(.decimalDigits).union(CharacterSet(charactersIn: " .'’()-"))
        return s.unicodeScalars.allSatisfy(allowed.contains) && s.contains(where: \.isLetter)
    }
}

// MARK: - Models (mirror the server's JSON)

struct DTUser: Codable, Identifiable, Hashable {
    let id: String
    let name: String
    /// The office and project ids they picked at their last check-in.
    var office: String?
    var project: String?
}

struct DTHolder: Codable {
    let id: String
    let name: String
    /// When they checked in, as the server sends it (ISO 8601).
    let since: String?
    /// What they use it for. Optional.
    var project: DTProject?

    static let dates: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    /// "4:39 PM" today, "22 Dec" before that.
    var sinceText: String? {
        guard let since, let date = Self.dates.date(from: since) else { return nil }
        return Calendar.current.isDateInToday(date)
            ? date.formatted(date: .omitted, time: .shortened)
            : date.formatted(.dateTime.day().month(.abbreviated))
    }

    /// "PS" for Priya Sharma.
    var initials: String {
        let letters = name.split(separator: " ").compactMap { word in word.first { $0.isLetter || $0.isNumber } } // skips emoji
        guard let first = letters.first, let last = letters.last else { return "?" }
        return (letters.count > 1 ? "\(first)\(last)" : "\(first)").uppercased()
    }
}

struct DTOffice: Codable, Identifiable, Hashable {
    let id: String
    let name: String
}

struct DTProject: Codable, Identifiable, Hashable {
    let id: String
    let name: String

    /// One that isn't on the server yet; it's added when they check in.
    static func new(_ name: String) -> DTProject { DTProject(id: PendingAction.newPrefix + name, name: name) }
    var isNew: Bool { id.hasPrefix(PendingAction.newPrefix) }
}

struct DTDeviceInfo: Codable {
    let id: Int
    let name: String
    let platform: String
}

struct DTState: Codable {
    let device: DTDeviceInfo
    var holder: DTHolder?
    var office: DTOffice?
    var users: [DTUser]
    /// Offices to choose from at check-in and return. Optional: a state cached by an older version has none.
    let offices: [DTOffice]?
    /// Who returned it last. Preselected at the next check-in.
    var lastHolderId: String?
    /// Not used for this long: the server marks it returned. 0 = never.
    let autoReturnHours: Double?
    /// Managed by our MDM: keep it locked to DeviceTrack while nobody has it.
    let lockWhenFree: Bool?
    /// What the phone may be used for; picking one is optional. Nil: the server is too old to know projects.
    var projects: [DTProject]?
    let canAddProjects: Bool?

    /// Is there anything to pick?
    var hasProjects: Bool { projects.map { !$0.isEmpty || canAddProjects == true } ?? false }
    func project(_ id: String?) -> DTProject? { id.flatMap { id in projects?.first { $0.id == id } } }
    var shouldLock: Bool { lockWhenFree == true && holder == nil }

    /// Everyone except whoever already has the phone, A–Z.
    var otherUsers: [DTUser] {
        users.filter { $0.id != holder?.id }
            .sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    }
    var headline: String { holder.map { "Checked out: \($0.name)" } ?? "Not checked out" }
    var place: String { office?.name ?? "Office unknown" }
    var summary: String { "\(device.name): \(headline) · \(place)" }
}

/// A check-out or return, kept on the phone until the server has it.
struct PendingAction: Codable, Identifiable {
    let id: UUID
    let path: String
    let userId: String?
    let name: String?
    let office: String?
    let at: Date
    /// The project's id, "" for none, or nil to not say. A new one goes by name.
    let projectId: String?
    let projectName: String?

    /// `project`: nil to not say, .some(nil) for none.
    init(path: String, userId: String? = nil, name: String? = nil, office: String? = nil, project: DTProject?? = nil) {
        id = UUID()
        at = Date()
        self.path = path
        self.userId = userId
        self.name = name
        self.office = office
        if let project {
            projectId = project?.isNew == true ? nil : project?.id ?? ""
            projectName = project?.isNew == true ? project?.name : nil
        } else {
            projectId = nil
            projectName = nil
        }
    }

    /// What the server gets: how long ago it happened, so the phone's clock doesn't have to be right, and the id, so an
    /// action that's sent again because the answer got lost counts once.
    var body: [String: Any] {
        var b: [String: Any] = ["agoMs": max(0, Int(Date().timeIntervalSince(at) * 1000)), "actionId": id.uuidString]
        if let userId { b["userId"] = userId }
        if let name { b["name"] = name }
        if let office { b["office"] = office }
        if let projectId { b["projectId"] = projectId }
        if let projectName { b["projectName"] = projectName }
        return b
    }

    static let newPrefix = "new:"

    /// The state as the server will report it once it has this action.
    func applied(to old: DTState) -> DTState {
        var s = old
        if let office, let place = s.offices?.first(where: { $0.id == office }) { s.office = place }
        if path == "/return" {
            s.lastHolderId = s.holder?.id ?? s.lastHolderId
            s.holder = nil
            return s
        }
        let project = projectName.map { name in
            s.projects?.first { $0.name.caseInsensitiveCompare(name) == .orderedSame } ?? DTProject.new(name)
        } ?? s.project(projectId)
        if let project, s.project(project.id) == nil { s.projects = (s.projects ?? []) + [project] }

        func isMeant(_ id: String, _ called: String) -> Bool {
            userId != nil ? id == userId : called.caseInsensitiveCompare(name ?? "") == .orderedSame
        }
        if path == "/project" {
            guard let holder = s.holder, isMeant(holder.id, holder.name) else { return s }
            s.holder?.project = project
            if let project, let i = s.users.firstIndex(where: { $0.id == holder.id }) { s.users[i].project = project.id }
            return s
        }
        let i = s.users.firstIndex { isMeant($0.id, $0.name) }
        var user = i.map { s.users[$0] } ?? DTUser(id: userId ?? Self.newPrefix + (name ?? ""), name: name ?? "?")
        user.office = office ?? user.office
        user.project = project?.id ?? user.project
        if let i { s.users[i] = user } else { s.users.append(user) }
        s.holder = DTHolder(id: user.id, name: user.name, since: DTHolder.dates.string(from: at), project: project)
        return s
    }
}

private struct EnrollResponse: Decodable {
    let token: String
    let state: DTState
}

private struct ErrorResponse: Decodable {
    let error: String
}

// MARK: - Local storage

final class DTStore {
    static let shared = DTStore()
    private var d: UserDefaults { DT.defaults }

    var serverURL: String {
        get { d.string(forKey: "serverURL") ?? "" }
        set { d.set(newValue, forKey: "serverURL") }
    }

    var token: String {
        get { d.string(forKey: "token") ?? "" }
        set { d.set(newValue, forKey: "token") }
    }

    var state: DTState? {
        get { d.data(forKey: "state").flatMap { try? JSONDecoder().decode(DTState.self, from: $0) } }
        set { d.set(newValue.flatMap { try? JSONEncoder().encode($0) }, forKey: "state") }
    }

    /// When the server last said how things are. What's shown may be older than what's true.
    var confirmedAt: Date? {
        get { d.object(forKey: "confirmedAt") as? Date }
        set { d.set(newValue, forKey: "confirmedAt") }
    }

    /// Check-outs and returns the server doesn't have yet, oldest first.
    var queue: [PendingAction] {
        get { d.data(forKey: "queue").flatMap { try? JSONDecoder().decode([PendingAction].self, from: $0) } ?? [] }
        set { d.set(try? JSONEncoder().encode(newValue), forKey: "queue") }
    }

    /// Why the server refused something that was saved offline, to tell the user once.
    var refused: String? {
        get { d.string(forKey: "refused") }
        set { d.set(newValue, forKey: "refused") }
    }
    /// Run the user's "DeviceTrack Return" shortcut after a return (Wi-Fi off, lock).
    var lockAfterReturn: Bool {
        get { d.bool(forKey: "lockAfterReturn") }
        set { d.set(newValue, forKey: "lockAfterReturn") }
    }
    /// That shortcut also turns Wi-Fi off. Then the phone can't be found until the next check-in.
    /// Not set yet: from before this was a choice, when it always did.
    var returnTurnsWifiOff: Bool {
        get { d.object(forKey: "returnTurnsWifiOff") as? Bool ?? lockAfterReturn }
        set { d.set(newValue, forKey: "returnTurnsWifiOff") }
    }
    /// Set while the dashboard tracks where this device is, until someone stops it there. Saved, so it goes on after a restart.
    var tracking: String? {
        get { d.string(forKey: "tracking") }
        set { d.set(newValue, forKey: "tracking") }
    }
    /// iOS shows its question about "Always" only once.
    var askedAlways: Bool {
        get { d.bool(forKey: "askedAlways") }
        set { d.set(newValue, forKey: "askedAlways") }
    }
    var wifiTurnedOff: Bool {
        get { d.bool(forKey: "wifiTurnedOff") }
        set { d.set(newValue, forKey: "wifiTurnedOff") }
    }

    /// The app locked the device to itself, and has to unlock it again (also after a restart).
    var selfLocked: Bool {
        get { d.bool(forKey: "selfLocked") }
        set { d.set(newValue, forKey: "selfLocked") }
    }

    var enrolled: Bool { !serverURL.isEmpty && !token.isEmpty }

    /// Removed on the dashboard: forgets what this phone was doing, not where the server is.
    func forget() {
        lock.withLock {
            for key in ["token", "state", "confirmedAt", "queue", "refused", "wifiTurnedOff", "tracking"] { d.removeObject(forKey: key) }
        }
    }

    // The state and the queue belong together. Never held during a request, so nobody waits for the network.
    private let lock = NSRecursiveLock()

    /// Saves the action and shows it straight away.
    func add(_ action: PendingAction) -> DTState? {
        lock.withLock {
            queue.append(action)
            if let s = state { state = action.applied(to: s) }
            return state
        }
    }

    /// Saves what the server says, with whatever still has to be sent on top. `sent`: the action it answers.
    @discardableResult
    func keep(_ s: DTState, sent: UUID? = nil) -> DTState {
        lock.withLock {
            if let sent { queue.removeAll { $0.id == sent } }
            let merged = queue.reduce(s) { $1.applied(to: $0) }
            state = merged
            confirmedAt = Date()
            return merged
        }
    }

    func drop(_ action: PendingAction, because why: String) {
        lock.withLock {
            queue.removeAll { $0.id == action.id }
            refused = [action.name, why].compactMap { $0 }.joined(separator: ": ")
        }
    }
}

// MARK: - API

struct ApiError: LocalizedError {
    let message: String
    /// Set when the server understood the request and said no. Anything else is like being offline.
    var refusedCode: Int?
    var errorDescription: String? { message }
}

/// Runs server calls one at a time, so saved actions are sent once and in order.
@MainActor
private enum Line {
    private static var last: Task<Void, Never>?

    static func run(_ op: @escaping @Sendable () async throws -> DTState) async throws -> DTState {
        let previous = last
        let task = Task { () async throws -> DTState in
            await previous?.value
            return try await op()
        }
        last = Task { _ = try? await task.value }
        return try await task.value
    }
}

/// Doesn't keep knocking when the server is down: after a failure, requests fail at once for 5 seconds, then 10, up to a
/// minute. Starts over when the network changes, the app is opened, or someone taps Try again.
private final class Patience: @unchecked Sendable {
    static let shared = Patience()
    private let lock = NSLock()
    private var failures = 0
    private var until = Date.distantPast

    var waiting: Bool { lock.withLock { Date() < until } }
    func worked() { lock.withLock { failures = 0; until = .distantPast } }
    func failed() {
        lock.withLock {
            failures += 1
            until = Date(timeIntervalSinceNow: min(60, 5 * pow(2, Double(min(failures, 5) - 1))))
        }
    }
}

/// Is this device on Wi-Fi? (An app can't see more, and can't switch it.)
final class DTNetwork: @unchecked Sendable {
    static let shared = DTNetwork()
    private let monitor = NWPathMonitor()
    private let lock = NSLock()
    private var path: NWPath?
    private var listener: (@Sendable (Bool) -> Void)?

    private init() {
        monitor.pathUpdateHandler = { [weak self] path in
            guard let self else { return }
            let tell = self.lock.withLock { () -> (@Sendable (Bool) -> Void)? in
                self.path = path
                return self.listener
            }
            tell?(path.status == .satisfied)
        }
        monitor.start(queue: .global(qos: .utility))
    }

    /// Nil: not known yet.
    var wifi: String? {
        lock.withLock { path.map { $0.status == .satisfied && $0.usesInterfaceType(.wifi) ? "connected" : "not_connected" } }
    }
    func onChange(_ handler: @escaping @Sendable (_ online: Bool) -> Void) { lock.withLock { listener = handler } }
}

/// Check-outs and returns never wait for the server: they're saved on the phone, shown straight away, and sent
/// in order before the next request that gets through. Call `heartbeat` to send them.
enum Api {
    /// Try the server again now, also if it didn't answer a moment ago.
    static func tryAgain() { Patience.shared.worked() }

    /// Sent along with every request, so the dashboard knows how this device is doing.
    private static var info: String? {
        var i: [String: Any] = ["pending": DTStore.shared.queue.count]
        let v = ProcessInfo.processInfo.operatingSystemVersion
        i["os"] = v.patchVersion > 0 ? "\(v.majorVersion).\(v.minorVersion).\(v.patchVersion)" : "\(v.majorVersion).\(v.minorVersion)"
        if let app = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String { i["app"] = app }
        if let wifi = DTNetwork.shared.wifi { i["wifi"] = wifi }
        return (try? JSONSerialization.data(withJSONObject: i)).flatMap { String(data: $0, encoding: .utf8) }
    }

    @MainActor
    private static func battery() -> [String: Any] {
        let device = UIDevice.current
        device.isBatteryMonitoringEnabled = true
        guard device.batteryLevel >= 0 else { return [:] } // not known, e.g. in the simulator
        return ["battery": Int((device.batteryLevel * 100).rounded()), "charging": device.batteryState == .charging || device.batteryState == .full]
    }

    private static func call<T: Decodable>(
        _ method: String, _ path: String, body: [String: Any]? = nil,
        auth: Bool = true, base: String? = nil, timeout: TimeInterval = 6
    ) async throws -> T {
        let root = (base ?? DTStore.shared.serverURL).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: root + "/api" + path) else { throw ApiError(message: "Invalid server URL") }
        if auth && Patience.shared.waiting { throw ApiError(message: "Can't reach the DeviceTrack server.") }
        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.httpMethod = method
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if auth { req.setValue("Bearer \(DTStore.shared.token)", forHTTPHeaderField: "Authorization") }
        if auth, let info { req.setValue(info, forHTTPHeaderField: "X-DT-Info") }
        if let body { req.httpBody = try JSONSerialization.data(withJSONObject: body) }

        let data: Data, response: URLResponse
        do {
            (data, response) = try await URLSession.shared.data(for: req)
        } catch {
            if error is CancellationError || (error as? URLError)?.code == .cancelled { throw error }
            if auth { Patience.shared.failed() }
            throw ApiError(message: auth ? "Can't reach the DeviceTrack server." : "Can't reach the server. Check the address and the Wi-Fi.")
        }
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(code) else {
            // Only the server's own "no" counts. A Wi-Fi login page or a crashed server is like being offline.
            guard let msg = (try? JSONDecoder().decode(ErrorResponse.self, from: data))?.error else {
                if auth { Patience.shared.failed() }
                throw ApiError(message: "Server error (\(code))")
            }
            if auth { if code < 500 { Patience.shared.worked() } else { Patience.shared.failed() } }
            if code == 401 && auth { DTStore.shared.token = "" } // removed on the server: enroll again
            throw ApiError(message: msg, refusedCode: code < 500 ? code : nil)
        }
        do {
            let answer = try JSONDecoder().decode(T.self, from: data)
            if auth { Patience.shared.worked() }
            return answer
        } catch { // a Wi-Fi login page, for example
            if auth { Patience.shared.failed() }
            throw ApiError(message: "That wasn't an answer from the DeviceTrack server.")
        }
    }

    static func enroll(server: String, key: String, name: String, model: String, osVersion: String, hardwareId: String) async throws -> DTState {
        let res: EnrollResponse = try await call("POST", "/enroll", body: [
            "enrollKey": key, "platform": "ios", "name": name, "model": model,
            "manufacturer": "Apple", "osVersion": osVersion, "hardwareId": hardwareId,
        ], auth: false, base: server, timeout: 10)
        DTStore.shared.serverURL = server.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        DTStore.shared.token = res.token
        Patience.shared.worked()
        return DTStore.shared.keep(res.state)
    }

    /// Saves the action and returns what the phone shows from now on. Quick: doesn't touch the network.
    private static func perform(_ action: PendingAction) throws -> DTState {
        guard let state = DTStore.shared.add(action) else { throw ApiError(message: "No connection.") }
        return state
    }

    /// Sends saved actions in order. Throws if still offline.
    private static func flush() async throws {
        let store = DTStore.shared
        var refused = false
        while let action = store.queue.first {
            do {
                store.keep(try await call("POST", action.path, body: action.body), sent: action.id)
            } catch let error as ApiError where error.refusedCode != nil {
                if error.refusedCode == 401 { throw error } // removed on the server
                store.drop(action, because: error.message)
                refused = true
            }
        }
        if refused, let s: DTState = try? await call("GET", "/state") { store.keep(s) }
    }

    static func state() async throws -> DTState {
        try await Line.run {
            try await flush()
            return DTStore.shared.keep(try await call("GET", "/state"))
        }
    }

    /// `trigger: "automation"` tells the server the phone is being used (a Shortcuts automation ran),
    /// so it can send a "Who's using this iPhone?" push when nobody is checked in.
    /// `inUse`: someone is using it right now, so the time until it's returned for lack of use starts again.
    static func heartbeat(trigger: String? = nil, inUse: Bool = false, timeout: TimeInterval = 6) async throws -> DTState {
        try await Line.run {
            try await flush()
            var body = await battery()
            body["inUse"] = inUse
            if let trigger { body["trigger"] = trigger }
            return DTStore.shared.keep(try await call("POST", "/heartbeat", body: body, timeout: timeout))
        }
    }

    /// `office` is the one they're in, `project` what it's for (nil: nothing in particular). The server remembers both.
    static func checkout(userId: String, office: String? = nil, project: DTProject? = nil) throws -> DTState {
        // Someone added while offline has no server id yet: go by name.
        if userId.hasPrefix(PendingAction.newPrefix) {
            return try checkoutNew(name: String(userId.dropFirst(PendingAction.newPrefix.count)), office: office, project: project)
        }
        return try perform(PendingAction(path: "/checkout", userId: userId, office: office, project: .some(project)))
    }

    /// "My name isn't in the list": adds the developer (or reuses the same name) and checks out to them.
    static func checkoutNew(name: String, office: String? = nil, project: DTProject? = nil) throws -> DTState {
        try perform(PendingAction(path: "/checkout-new", name: name, office: office, project: .some(project)))
    }

    /// The holder uses it for something else now, or (nil) for nothing in particular.
    static func setProject(_ project: DTProject?) throws -> DTState {
        guard let holder = DTStore.shared.state?.holder else { throw ApiError(message: "Nobody has it.") }
        let isNew = holder.id.hasPrefix(PendingAction.newPrefix)
        return try perform(PendingAction(path: "/project", userId: isNew ? nil : holder.id, name: isNew ? holder.name : nil, project: .some(project)))
    }

    /// `office` is where the phone is being left, chosen by whoever returns it.
    static func giveBack(office: String? = nil) throws -> DTState {
        try perform(PendingAction(path: "/return", office: office))
    }

    static func lockState(locked: Bool) async throws {
        struct Ok: Decodable { let ok: Bool }
        let _: Ok = try await call("POST", "/lock-state", body: ["locked": locked])
    }

    /// What the dashboard wants from this phone now. See Finder.
    struct Commands: Decodable {
        let ring: String?
        let locate: String?
    }

    /// `locate=` tells the server this version can send its location.
    static func commands() async throws -> Commands {
        try await call("GET", "/commands?locate=", timeout: 6)
    }

    static func ringReport(id: String, state: String) async throws {
        struct Ok: Decodable { let ok: Bool }
        let _: Ok = try await call("POST", "/ring", body: ["id": id, "state": state], timeout: 6)
    }

    static func sendLocation(_ body: [String: Any]) async throws {
        struct Ok: Decodable { let ok: Bool }
        let _: Ok = try await call("POST", "/location", body: body, timeout: 6)
    }

    static func registerPush(token: String, env: String) async throws {
        struct Ok: Decodable { let ok: Bool }
        let _: Ok = try await call("POST", "/push-token", body: ["token": token, "env": env])
    }
}
