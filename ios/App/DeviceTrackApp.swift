import SwiftUI
import UIKit
import UserNotifications
import BackgroundTasks
import WidgetKit
import Network

@main
struct DeviceTrackApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @StateObject private var model = AppModel.shared
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            ContentView()
                .preferredColorScheme(.light) // one light theme on every screen
                .environmentObject(model)
                .onOpenURL { url in
                    if url.host == "checkin" { model.askWho() }
                }
        }
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .active: Task { await model.becameActive() }
            case .background:
                model.quietAfterReturn = false
                AppModel.scheduleBackgroundRefresh()
            default: break
            }
        }
        .backgroundTask(.appRefresh(AppModel.refreshTaskId)) {
            await AppModel.backgroundRefresh()
        }
    }
}

@MainActor
final class AppModel: ObservableObject {
    static let shared = AppModel()
    static let refreshTaskId = "com.devicetrack.refresh"

    @Published var state: DTState? = DTStore.shared.state
    @Published var enrolled = DTStore.shared.enrolled
    @Published var showCheckIn = false
    @Published var busy = false
    @Published var error: String?
    /// Check-outs or returns made offline, not sent yet.
    @Published var waitingToSend = !DTStore.shared.queue.isEmpty
    /// Something saved offline was turned down later. Shown until they close it.
    @Published var notice: String?
    private let network = NWPathMonitor()
    /// Set by a return, so the check-in screen doesn't pop straight back up. Cleared when the app is left.
    var quietAfterReturn = false

    private init() {
        // Back online while the app is open: send what was saved.
        network.pathUpdateHandler = { path in
            guard path.status == .satisfied else { return }
            Task { @MainActor in
                if AppModel.shared.waitingToSend { await AppModel.shared.refresh() }
            }
        }
        network.start(queue: .main)
    }

    /// Every time the app comes to the front: refresh, and if nobody is checked in, ask who it is.
    func becameActive() async {
        guard enrolled else { return }
        await run { try await Api.heartbeat(inUse: true) }
        if state?.holder == nil && !quietAfterReturn { askWho() }
    }

    func askWho() {
        guard enrolled, !showCheckIn else { return }
        error = nil
        showCheckIn = true
    }

    /// Only called while the app is open, or for "Still using it": both mean the phone is in use.
    func refresh() async {
        await run { try await Api.heartbeat(inUse: true) }
    }

    func checkout(_ user: DTUser, office: String?) async {
        await run { try await Api.checkout(userId: user.id, office: office) }
        if error == nil { checkedIn() }
    }

    /// "Just looking": close the screen, and keep automations quiet for 5 minutes.
    func snooze() {
        DTStore.shared.snoozedUntil = Date(timeIntervalSinceNow: 5 * 60)
        showCheckIn = false
    }

    func addAndCheckout(name: String, office: String?) async {
        await run { try await Api.checkoutNew(name: name, office: office) }
        if error == nil { checkedIn() }
    }

    private func checkedIn() {
        showCheckIn = false
        LockShortcut.afterCheckIn()
    }

    func giveBack(office: DTOffice? = nil) async {
        quietAfterReturn = true
        await run { try await Api.giveBack(office: office?.id) }
        if error == nil { LockShortcut.afterReturn() }
    }

    func enroll(server: String, key: String, name: String) async {
        busy = true
        defer { busy = false }
        do {
            let s = try await Api.enroll(
                server: server, key: key, name: name,
                model: DT.model, osVersion: UIDevice.current.systemVersion,
                hardwareId: DeviceInfo.hardwareId())
            apply(s)
            enrolled = true
            error = nil
            await Self.requestPush()
        } catch {
            self.error = error.localizedDescription
        }
    }

    func unenroll() {
        DTStore.shared.clear()
        StillUsing.cancel()
        state = nil
        notice = nil
        waitingToSend = false
        enrolled = false
        showCheckIn = false
        WidgetCenter.shared.reloadAllTimelines()
    }

    private func run(_ op: () async throws -> DTState) async {
        busy = true
        defer {
            busy = false
            waitingToSend = !DTStore.shared.queue.isEmpty
            if let why = DTStore.shared.refused {
                DTStore.shared.refused = nil
                notice = "The server didn't accept a saved check-in. \(why)"
            }
        }
        do {
            apply(try await op())
            error = nil
        } catch {
            self.error = error.localizedDescription
            if !DTStore.shared.enrolled { // removed on the server
                enrolled = false
                showCheckIn = false
            }
        }
    }

    private func apply(_ s: DTState) {
        state = s
        StillUsing.restart(s)
        WidgetCenter.shared.reloadAllTimelines()
    }

    // MARK: push + background refresh

    static func requestPush() async {
        let granted = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        if granted { UIApplication.shared.registerForRemoteNotifications() }
    }

    nonisolated static func scheduleBackgroundRefresh() {
        let req = BGAppRefreshTaskRequest(identifier: refreshTaskId)
        req.earliestBeginDate = Date(timeIntervalSinceNow: 30 * 60)
        try? BGTaskScheduler.shared.submit(req)
    }

    nonisolated static func backgroundRefresh() async {
        scheduleBackgroundRefresh()
        guard DTStore.shared.enrolled else { return }
        if let s = try? await Api.heartbeat(), s.holder == nil { StillUsing.cancel() }
        WidgetCenter.shared.reloadAllTimelines()
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        StillUsing.register()
        if DTStore.shared.enrolled { application.registerForRemoteNotifications() }
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
        #if DEBUG
        let env = "sandbox"
        #else
        let env = "production"
        #endif
        Task { try? await Api.registerPush(token: hex, env: env) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        print("Push registration failed: \(error.localizedDescription)")
    }

    // Tapping "Who's using this iPhone?" opens the check-in sheet. "Still using it?" keeps the phone checked out.
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        let stillUsing = response.notification.request.identifier == StillUsing.id
        Task { @MainActor in
            if stillUsing { await AppModel.shared.refresh() }
            // Answered too late, so it was returned already: ask who has it.
            if !stillUsing || AppModel.shared.state?.holder == nil { AppModel.shared.askWho() }
            completionHandler()
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .sound])
    }
}

enum DeviceInfo {
    /// A random ID kept in the Keychain, which survives deleting and reinstalling the app,
    /// so a reinstalled phone keeps its record and history on the server.
    static func hardwareId() -> String {
        let account = "devicetrack.hardwareId"
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
        ]
        var item: CFTypeRef?
        if SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
           let data = item as? Data, let id = String(data: data, encoding: .utf8) {
            return id
        }
        let id = UUID().uuidString
        let add: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrAccount as String: account,
            kSecValueData as String: Data(id.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        SecItemAdd(add as CFDictionary, nil)
        return id
    }
}
