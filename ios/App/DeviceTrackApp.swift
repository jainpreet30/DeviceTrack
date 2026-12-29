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
            case .active:
                // Back from the background: someone has it in their hand. Not after Control Center or a banner.
                let opened = model.wasAway
                model.wasAway = false
                Task { await Finder.shared.check(opened: opened) }
                Task { await model.becameActive() }
            case .background:
                model.quietAfterReturn = false
                model.wasAway = true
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
    /// The device is held in DeviceTrack: nothing else can be opened.
    @Published var held = SelfLock.isOn
    /// The app was in the background, or not running.
    var wasAway = true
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
        NotificationCenter.default.addObserver(forName: UIAccessibility.guidedAccessStatusDidChangeNotification,
                                               object: nil, queue: .main) { _ in
            Task { @MainActor in AppModel.shared.held = SelfLock.isOn }
        }
    }

    /// While the app is open, look now and then what the dashboard wants (also works without push), and while
    /// locked, whether it was unlocked or checked out there.
    func watchWhileLocked() async {
        while !Task.isCancelled {
            // Often while ringing, to hear "Stop".
            try? await Task.sleep(nanoseconds: Finder.shared.ringing == nil ? 15_000_000_000 : 3_000_000_000)
            guard enrolled, UIApplication.shared.applicationState == .active else { continue }
            Task { await Finder.shared.check() }
            guard held, enrolled, !busy, UIApplication.shared.applicationState == .active else { continue }
            if let s = try? await Api.heartbeat(timeout: 5) {
                apply(s)
                if s.holder != nil && showCheckIn && !busy { showCheckIn = false }
            }
        }
    }

    /// Every time the app comes to the front: refresh, and if nobody is checked in, ask who it is.
    func becameActive() async {
        guard enrolled else { return }
        SelfLock.update() // from what's saved, before asking the server: also right when offline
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
        SelfLock.update()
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
                SelfLock.update() // never stay locked to an app that can't check anyone in
            }
        }
    }

    private func apply(_ s: DTState) {
        state = s
        StillUsing.restart(s)
        SelfLock.update()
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
        await Finder.shared.check()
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

    /// A push that wakes the app, with or without an alert. iOS gives it about 30 seconds.
    func application(_ application: UIApplication, didReceiveRemoteNotification userInfo: [AnyHashable: Any],
                     fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void) {
        Task { @MainActor in
            if userInfo["hush"] != nil { Finder.shared.clearAlert() }
            await Finder.shared.check()
            completionHandler(.newData)
        }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        print("Push registration failed: \(error.localizedDescription)")
    }

    // Tapping "Who's using this iPhone?" opens the check-in sheet. "Still using it?" keeps the phone checked out.
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        // Tapped, or "Found it": either way someone has it. Swiping it away isn't reported to us.
        if response.notification.request.content.categoryIdentifier == Finder.category {
            let id = response.notification.request.content.userInfo["ring"] as? String
            Task { @MainActor in
                if let id { await Finder.shared.found(id) }
                completionHandler()
            }
            return
        }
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
        // While the app is open it rings by itself, louder.
        completionHandler(notification.request.content.categoryIdentifier == Finder.category ? [] : [.banner, .sound])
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
