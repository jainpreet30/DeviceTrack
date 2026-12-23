// Shared by the app and the widget: models, local storage (App Group) and the server API.
import Foundation

enum DT {
    /// App Group shared with the widget. Set in project.yml (APP_GROUP_ID).
    static let appGroup: String =
        (Bundle.main.object(forInfoDictionaryKey: "DTAppGroup") as? String) ?? "group.com.testscenario.devicetrack.ios"
    static var defaults: UserDefaults { UserDefaults(suiteName: appGroup) ?? .standard }
}

// MARK: - Models (mirror the server's JSON)

struct DTUser: Codable, Identifiable, Hashable {
    let id: String
    let name: String
}

struct DTHolder: Codable {
    let id: String
    let name: String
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
    /// Offices to choose from when returning. Optional: a state cached by an older version has none.
    let offices: [DTOffice]?

    /// Everyone except whoever already has the phone, A–Z.
    var otherUsers: [DTUser] {
        users.filter { $0.id != holder?.id }
            .sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    }
    var headline: String { holder.map { "Checked out: \($0.name)" } ?? "Not checked out" }
    var place: String { office?.name ?? "Office unknown" }
    var summary: String { "\(device.name): \(headline) · \(place)" }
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

    var enrolled: Bool { !serverURL.isEmpty && !token.isEmpty }

    func clear() {
        for key in ["serverURL", "token", "state", "snoozedUntil"] { d.removeObject(forKey: key) }
    }
}

// MARK: - API

struct ApiError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

enum Api {
    private static func call<T: Decodable>(
        _ method: String, _ path: String, body: [String: Any]? = nil,
        auth: Bool = true, base: String? = nil
    ) async throws -> T {
        let root = (base ?? DTStore.shared.serverURL).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: root + "/api" + path) else { throw ApiError(message: "Invalid server URL") }
        var req = URLRequest(url: url, timeoutInterval: 10)
        req.httpMethod = method
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if auth { req.setValue("Bearer \(DTStore.shared.token)", forHTTPHeaderField: "Authorization") }
        if let body { req.httpBody = try JSONSerialization.data(withJSONObject: body) }

        let (data, response) = try await URLSession.shared.data(for: req)
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(code) else {
            if code == 401 && auth { DTStore.shared.token = "" } // removed on the server: enroll again
            let msg = (try? JSONDecoder().decode(ErrorResponse.self, from: data))?.error ?? "Server error (\(code))"
            throw ApiError(message: msg)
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

    static func state() async throws -> DTState { keep(try await call("GET", "/state")) }

    /// `trigger: "automation"` tells the server the phone is being used (a Shortcuts automation ran),
    /// so it can send a "Who's using this iPhone?" push when nobody is checked in.
    static func heartbeat(trigger: String? = nil) async throws -> DTState {
        var body: [String: Any] = [:]
        if let trigger { body["trigger"] = trigger }
        return keep(try await call("POST", "/heartbeat", body: body))
    }

    static func checkout(userId: String) async throws -> DTState {
        keep(try await call("POST", "/checkout", body: ["userId": userId]))
    }

    /// "My name isn't in the list": adds the developer (or reuses the same name) and checks out to them.
    static func checkoutNew(name: String) async throws -> DTState {
        keep(try await call("POST", "/checkout-new", body: ["name": name]))
    }

    /// `office` is where the phone is being left, chosen by whoever returns it.
    static func giveBack(office: String? = nil) async throws -> DTState {
        var body: [String: Any] = [:]
        if let office { body["office"] = office }
        let s: DTState = try await call("POST", "/return", body: body)
        DTStore.shared.snoozedUntil = nil // the next person gets asked
        return keep(s)
    }

    static func registerPush(token: String, env: String) async throws {
        struct Ok: Decodable { let ok: Bool }
        let _: Ok = try await call("POST", "/push-token", body: ["token": token, "env": env])
    }
}
