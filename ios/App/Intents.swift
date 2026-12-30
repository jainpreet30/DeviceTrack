// Actions for the Shortcuts app. iOS can't open an app on unlock, so these are the hooks
// for personal automations, e.g. "When I join Office A Wi-Fi → Update DeviceTrack location".
import AppIntents
import WidgetKit

struct UpdateLocationIntent: AppIntent {
    static let title: LocalizedStringResource = "Update DeviceTrack location"
    static let description: IntentDescription? = IntentDescription(
        "Tells DeviceTrack which office this device is in. Use it in an automation that runs when the phone joins office Wi-Fi.")
    static let openAppWhenRun: Bool = false

    func perform() async throws -> some IntentResult & ProvidesDialog {
        Api.tryAgain() // it may only be reachable since a moment ago
        let s = try await Api.heartbeat(trigger: "automation", inUse: true)
        StillUsing.restart(s)
        WidgetCenter.shared.reloadAllTimelines()
        Task { await Finder.shared.check() } // a location request may be waiting; don't hold up the automation
        return .result(dialog: IntentDialog(stringLiteral: s.summary))
    }
}

/// Yes/no for an "If" in Shortcuts, so an automation only opens check-in when nobody has the phone.
struct NeedsCheckInIntent: AppIntent {
    static let title: LocalizedStringResource = "Does this device need check-in?"
    static let description: IntentDescription? = IntentDescription(
        "True when nobody is checked in. False when someone has this device.")
    static let openAppWhenRun: Bool = false

    func perform() async throws -> some IntentResult & ReturnsValue<Bool> {
        .result(value: await checkInNeeded())
    }
}

/// Does nobody have this device? Runs each time a chosen app opens, so it must be quick, also offline.
private func checkInNeeded() async -> Bool {
    let store = DTStore.shared
    guard store.enrolled else { return false }
    // Something is waiting to be sent: this device knows better than the server.
    if store.queue.isEmpty, let fresh = try? await Api.heartbeat(inUse: true, timeout: 3) { StillUsing.restart(fresh) }
    return store.enrolled && store.state?.holder == nil // the last known answer when offline
}

#if compiler(>=6.2)
/// The whole check in one action: opens DeviceTrack only when nobody has the device. Before iOS 26 an action
/// can't decide that by itself without a confirmation, so older versions use the "If" above.
@available(iOS 26.0, *)
struct RequireCheckInIntent: AppIntent {
    static let title: LocalizedStringResource = "Require check-in"
    static let description: IntentDescription? = IntentDescription(
        "Opens DeviceTrack when nobody is checked in, and does nothing otherwise. Use it in an automation that runs when a test app is opened.")
    static var supportedModes: IntentModes { [.background, .foreground(.dynamic)] }

    @MainActor
    func perform() async throws -> some IntentResult {
        if await checkInNeeded() {
            try await continueInForeground(alwaysConfirm: false)
            AppModel.shared.askWho()
        }
        return .result()
    }
}
#endif

struct CheckInIntent: AppIntent {
    static let title: LocalizedStringResource = "Check in to DeviceTrack"
    static let description: IntentDescription? = IntentDescription("Opens DeviceTrack and asks who is using this device.")
    static let openAppWhenRun: Bool = true

    @MainActor
    func perform() async throws -> some IntentResult {
        AppModel.shared.askWho()
        return .result()
    }
}

/// An office in the Shortcuts picker, taken from the list the server last sent.
struct OfficeEntity: AppEntity {
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Office"
    static let defaultQuery = OfficeQuery()

    let id: String
    let name: String

    var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(name)") }
}

struct OfficeQuery: EntityQuery {
    private var all: [OfficeEntity] {
        (DTStore.shared.state?.offices ?? []).map { OfficeEntity(id: $0.id, name: $0.name) }
    }

    func entities(for identifiers: [String]) async throws -> [OfficeEntity] {
        all.filter { identifiers.contains($0.id) }
    }

    func suggestedEntities() async throws -> [OfficeEntity] { all }
}

struct ReturnDeviceIntent: AppIntent {
    static let title: LocalizedStringResource = "Return device in DeviceTrack"
    static let description: IntentDescription? = IntentDescription("Marks this device as returned. Set the office it's left in, or leave it empty to be asked each time.")
    static let openAppWhenRun: Bool = false

    @Parameter(title: "Office")
    var office: OfficeEntity?

    func perform() async throws -> some IntentResult & ProvidesDialog {
        if office == nil, !(DTStore.shared.state?.offices ?? []).isEmpty {
            throw $office.needsValueError("Where are you leaving it?")
        }
        var s = try Api.giveBack(office: office?.id)
        Api.tryAgain()
        if let sent = try? await Api.heartbeat(timeout: 4) { s = sent } // offline: sent when DeviceTrack can
        StillUsing.restart(s)
        WidgetCenter.shared.reloadAllTimelines()
        return .result(dialog: IntentDialog(stringLiteral: s.summary))
    }
}

struct DeviceTrackShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: CheckInIntent(),
                    phrases: ["Check in to \(.applicationName)"],
                    shortTitle: "Check in",
                    systemImageName: "person.crop.circle.badge.checkmark")
        AppShortcut(intent: UpdateLocationIntent(),
                    phrases: ["Update \(.applicationName) location"],
                    shortTitle: "Update location",
                    systemImageName: "location")
        AppShortcut(intent: ReturnDeviceIntent(),
                    phrases: ["Return device in \(.applicationName)"],
                    shortTitle: "Return device",
                    systemImageName: "arrow.uturn.backward.circle")
    }
}
