// Shared by the app and the widget: models, local storage (App Group) and the server API.
import Foundation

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
    /// The office id they picked at their last check-in.
    let office: String?
}

struct DTHolder: Codable {
    let id: String
    let name: String
    /// When they checked in, as the server sends it (ISO 8601).
    let since: String?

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

struct DTDeviceInfo: Codable {
    let id: Int
    let name: String
    let platform: String
}

struct DTState: Codable {
    let device: DTDeviceInfo
    let holder: DTHolder?
    let office: DTOffice?
    let users: [DTUser]
    /// Offices to choose from at check-in and return. Optional: a state cached by an older version has none.
    let offices: [DTOffice]?
    /// Who returned it last. Preselected at the next check-in.
    let lastHolderId: String?
    /// Not used for this long: the server marks it returned. 0 = never.
    let autoReturnHours: Double?
    /// Managed by our MDM: keep it locked to DeviceTrack while nobody has it.
    let lockWhenFree: Bool?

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

    init(path: String, userId: String? = nil, name: String? = nil, office: String? = nil) {
        id = UUID()
        at = Date()
        self.path = path
        self.userId = userId
        self.name = name
        self.office = office
    }

    /// What the server gets: how long ago it happened, so the phone's clock doesn't have to be right.
    var body: [String: Any] {
        var b: [String: Any] = ["agoMs": max(0, Int(Date().timeIntervalSince(at) * 1000))]
        if let userId { b["userId"] = userId }
        if let name { b["name"] = name }
        if let office { b["office"] = office }
        return b
    }

    static let newPrefix = "new:"

    /// The state as the server will report it once it has this action.
    func applied(to s: DTState) -> DTState {
        var users = s.users
        var holder: DTHolder?
        if path != "/return" {
            let i = users.firstIndex {
                userId != nil ? $0.id == userId : $0.name.caseInsensitiveCompare(name ?? "") == .orderedSame
            }
            let old = i.map { users[$0] }
            let user = DTUser(id: old?.id ?? userId ?? Self.newPrefix + (name ?? ""),
                              name: old?.name ?? name ?? "?", office: office ?? old?.office)
            if let i { users[i] = user } else { users.append(user) }
            holder = DTHolder(id: user.id, name: user.name, since: DTHolder.dates.string(from: at))
        }
        let place = s.offices?.first { $0.id == office } ?? s.office
        return DTState(device: s.device, holder: holder, office: place, users: users, offices: s.offices,
                       lastHolderId: path == "/return" ? s.holder?.id ?? s.lastHolderId : s.lastHolderId,
                       autoReturnHours: s.autoReturnHours, lockWhenFree: s.lockWhenFree)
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

    /// "Just looking" was tapped: automations don't ask again until this time.
    var snoozedUntil: Date? {
        get { d.object(forKey: "snoozedUntil") as? Date }
        set { d.set(newValue, forKey: "snoozedUntil") }
    }
    var snoozed: Bool { snoozedUntil.map { $0 > Date() } ?? false }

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

    func clear() {
        for key in ["serverURL", "token", "state", "snoozedUntil", "queue", "refused", "lockAfterReturn", "returnTurnsWifiOff", "wifiTurnedOff"] { d.removeObject(forKey: key) }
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

/// Check-outs and returns also work offline: they're saved on the phone, shown straight away, and sent
/// in order before the next request that gets through.
enum Api {
    private static func call<T: Decodable>(
        _ method: String, _ path: String, body: [String: Any]? = nil,
        auth: Bool = true, base: String? = nil, timeout: TimeInterval = 10
    ) async throws -> T {
        let root = (base ?? DTStore.shared.serverURL).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: root + "/api" + path) else { throw ApiError(message: "Invalid server URL") }
        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.httpMethod = method
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if auth { req.setValue("Bearer \(DTStore.shared.token)", forHTTPHeaderField: "Authorization") }
        if let body { req.httpBody = try JSONSerialization.data(withJSONObject: body) }

        let (data, response) = try await URLSession.shared.data(for: req)
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(code) else {
            // Only the server's own "no" counts. A Wi-Fi login page or a crashed server is like being offline.
            guard let msg = (try? JSONDecoder().decode(ErrorResponse.self, from: data))?.error else {
                throw ApiError(message: "Server error (\(code))")
            }
            if code == 401 && auth { DTStore.shared.token = "" } // removed on the server: enroll again
            throw ApiError(message: msg, refusedCode: code < 500 ? code : nil)
        }
        return try JSONDecoder().decode(T.self, from: data)
    }

    @discardableResult
    private static func keep(_ s: DTState) -> DTState {
        DTStore.shared.state = s
        return s
    }

    static func enroll(server: String, key: String, name: String, model: String, osVersion: String, hardwareId: String) async throws -> DTState {
        let res: EnrollResponse = try await call("POST", "/enroll", body: [
            "enrollKey": key, "platform": "ios", "name": name, "model": model,
            "manufacturer": "Apple", "osVersion": osVersion, "hardwareId": hardwareId,
        ], auth: false, base: server)
        DTStore.shared.serverURL = server.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        DTStore.shared.token = res.token
        return keep(res.state)
    }

    /// Saves the action, then sends everything that's waiting. Offline: returns what the phone shows meanwhile.
    private static func perform(_ action: PendingAction) async throws -> DTState {
        try await Line.run {
            DTStore.shared.queue.append(action)
            do {
                try await flush(mine: action.id)
            } catch let error as ApiError where error.refusedCode != nil {
                throw error
            } catch {
                // Offline: it stays in the queue.
            }
            guard let state = DTStore.shared.state else { throw ApiError(message: "No connection.") }
            return state
        }
    }

    /// Sends saved actions in order. Throws if still offline, or if `mine` is refused.
    private static func flush(mine: UUID? = nil) async throws {
        let store = DTStore.shared
        var refused = false
        while let action = store.queue.first {
            do {
                let s: DTState = try await call("POST", action.path, body: action.body)
                keep(s)
                store.queue.removeAll { $0.id == action.id }
            } catch let error as ApiError where error.refusedCode != nil {
                if error.refusedCode == 401 { throw error } // removed on the server
                store.queue.removeAll { $0.id == action.id }
                if action.id == mine { throw error }
                store.refused = [action.name, error.message].compactMap { $0 }.joined(separator: ": ")
                refused = true
            } catch {
                if let s = store.state { store.state = store.queue.reduce(s) { $1.applied(to: $0) } }
                throw error
            }
        }
        if refused, let s: DTState = try? await call("GET", "/state") { keep(s) }
    }

    static func state() async throws -> DTState {
        try await Line.run {
            try await flush()
            return keep(try await call("GET", "/state"))
        }
    }

    /// `trigger: "automation"` tells the server the phone is being used (a Shortcuts automation ran),
    /// so it can send a "Who's using this iPhone?" push when nobody is checked in.
    /// `inUse`: someone is using it right now, so the time until it's returned for lack of use starts again.
    static func heartbeat(trigger: String? = nil, inUse: Bool = false, timeout: TimeInterval = 10) async throws -> DTState {
        try await Line.run {
            try await flush()
            var body: [String: Any] = ["inUse": inUse]
            if let trigger { body["trigger"] = trigger }
            return keep(try await call("POST", "/heartbeat", body: body, timeout: timeout))
        }
    }

    /// `office` is the one they're in. The server remembers it for their next check-in.
    static func checkout(userId: String, office: String? = nil) async throws -> DTState {
        // Someone added while offline has no server id yet: go by name.
        if userId.hasPrefix(PendingAction.newPrefix) {
            return try await checkoutNew(name: String(userId.dropFirst(PendingAction.newPrefix.count)), office: office)
        }
        return try await perform(PendingAction(path: "/checkout", userId: userId, office: office))
    }

    /// "My name isn't in the list": adds the developer (or reuses the same name) and checks out to them.
    static func checkoutNew(name: String, office: String? = nil) async throws -> DTState {
        try await perform(PendingAction(path: "/checkout-new", name: name, office: office))
    }

    /// `office` is where the phone is being left, chosen by whoever returns it.
    static func giveBack(office: String? = nil) async throws -> DTState {
        let s = try await perform(PendingAction(path: "/return", office: office))
        DTStore.shared.snoozedUntil = nil // the next person gets asked
        return s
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
