// Actions for the Shortcuts app. iOS can't open an app on unlock, so these are the hooks
// for personal automations, e.g. "When I join Office A Wi-Fi → Update DeviceTrack location".
import AppIntents
import WidgetKit

struct UpdateLocationIntent: AppIntent {
    static let title: LocalizedStringResource = "Update DeviceTrack location"
    static let description: IntentDescription? = IntentDescription(
        "Tells DeviceTrack which office this iPhone is in. Use it in an automation that runs when the phone joins office Wi-Fi.")
    static let openAppWhenRun: Bool = false

    func perform() async throws -> some IntentResult & ProvidesDialog {
        let s = try await Api.heartbeat(trigger: "automation")
        WidgetCenter.shared.reloadAllTimelines()
        return .result(dialog: IntentDialog(stringLiteral: s.summary))
    }
}

struct CheckInIntent: AppIntent {
    static let title: LocalizedStringResource = "Check in to DeviceTrack"
    static let description: IntentDescription? = IntentDescription("Opens DeviceTrack and asks who is using this iPhone.")
    static let openAppWhenRun: Bool = true

    @MainActor
    func perform() async throws -> some IntentResult {
        AppModel.shared.showCheckIn = true
        return .result()
    }
}

struct ReturnDeviceIntent: AppIntent {
    static let title: LocalizedStringResource = "Return device in DeviceTrack"
    static let description: IntentDescription? = IntentDescription("Marks this iPhone as returned (not checked out to anyone).")
    static let openAppWhenRun: Bool = false

    func perform() async throws -> some IntentResult & ProvidesDialog {
        let s = try await Api.giveBack()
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
