import SwiftUI
import UIKit
import UserNotifications
import BackgroundTasks
import WidgetKit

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
    /// The last try didn't reach the server: what's shown is what this phone remembers.
    @Published var unreachable = false
    /// Check-outs or returns made offline, not sent yet.
    @Published var waitingToSend = !DTStore.shared.queue.isEmpty
    /// Something saved offline was turned down later. Shown until they close it.
    @Published var notice: String?
    /// The device is held in DeviceTrack: nothing else can be opened.
    @Published var held = SelfLock.isOn
    /// The app was in the background, or not running.
    var wasAway = true
    /// The check-in screen came up by itself, because nobody had the phone.
    private var askedByItself = false
    /// Keeps the app running for a moment while it sends something.
    private var sending = UIBackgroundTaskIdentifier.invalid
    /// Set by a return, so the check-in screen doesn't pop straight back up. Cleared when the app is left.
    var quietAfterReturn = false

    private init() {
        // The network changed while the app is open: send what was saved, and see what's new.
        DTNetwork.shared.onChange { online in
            guard online else { return }
            Task { @MainActor in
                Api.tryAgain()
                let model = AppModel.shared
                if model.waitingToSend || model.unreachable { await model.refresh() }
            }
        }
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
            // Api keeps the time between tries: 5 seconds at first, a minute at most.
            if waitingToSend || unreachable { await refresh() }
            guard held, enrolled, !busy, UIApplication.shared.applicationState == .active else { continue }
            if let s = try? await Api.heartbeat(timeout: 5) {
                apply(s)
                if s.holder != nil && showCheckIn && !busy { showCheckIn = false }
            }
        }
    }

    /// Every time the app comes to the front: if nobody is checked in, ask who it is. Shown at once from what the phone
    /// remembers; what the server says follows.
    func becameActive() async {
        guard enrolled else { return }
        state = DTStore.shared.state // may have changed in a Shortcuts action
        SelfLock.update()
        let wasFree = state?.holder == nil
        if wasFree && !quietAfterReturn && !showCheckIn {
            askWho()
            askedByItself = true
        }
        Api.tryAgain()
        await refresh()
        // Returned on the dashboard in the meantime. (If it was free already, they were asked, and may have gone back.)
        if !wasFree && state?.holder == nil && !quietAfterReturn { askWho() }
    }

    func askWho() {
        guard enrolled, !showCheckIn else { return }
        error = nil
        askedByItself = false
        showCheckIn = true
    }

    /// Only called while the app is open, or for "Still using it": both mean the phone is in use.
    func refresh() async {
        await sync { try await Api.heartbeat(inUse: true) }
        // Given to someone on the dashboard in the meantime.
        if askedByItself && showCheckIn && state?.holder != nil { showCheckIn = false }
    }

    /// "Try again", or pulled down.
    func retry() async {
        busy = true
        defer { busy = false }
        Api.tryAgain()
        await refresh()
    }

    func checkout(_ user: DTUser, office: String?, project: DTProject?) {
        if save({ try Api.checkout(userId: user.id, office: office, project: project) }) { checkedIn() }
    }

    func addAndCheckout(name: String, office: String?, project: DTProject?) {
        if save({ try Api.checkoutNew(name: name, office: office, project: project) }) { checkedIn() }
    }

    func setProject(_ project: DTProject?) {
        if save({ try Api.setProject(project) }) { send() }
    }

    private func checkedIn() {
        showCheckIn = false
        send()
        LockShortcut.afterCheckIn()
    }

    func giveBack(office: DTOffice? = nil) {
        quietAfterReturn = true
        guard save({ try Api.giveBack(office: office?.id) }) else { return }
        send()
        LockShortcut.afterReturn()
    }

    /// Done on the phone, without waiting for the server.
    private func save(_ op: () throws -> DTState) -> Bool {
        do {
            apply(try op())
            error = nil
            waitingToSend = true
            return true
        } catch {
            self.error = error.localizedDescription
            return false
        }
    }

    /// Sends it, also when they leave the app or lock the phone right after.
    private func send() {
        endSending()
        let id = UIApplication.shared.beginBackgroundTask {
            MainActor.assumeIsolated { AppModel.shared.endSending() }
        }
        sending = id
        Api.tryAgain()
        Task {
            await refresh()
            if sending == id { endSending() }
        }
    }

    private func endSending() {
        if sending != .invalid { UIApplication.shared.endBackgroundTask(sending) }
        sending = .invalid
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

    /// Someone removed this device on the dashboard. That's the only way to stop tracking it.
    private func removed() {
        DTStore.shared.forget()
        StillUsing.cancel()
        state = nil
        notice = nil
        error = nil
        unreachable = false
        enrolled = false
        showCheckIn = false
        Task { await Finder.shared.check() } // no longer enrolled: stops location tracking
        SelfLock.update() // never stay locked to an app that can't check anyone in
        WidgetCenter.shared.reloadAllTimelines()
    }

    private func sync(_ op: () async throws -> DTState) async {
        do {
            apply(try await op())
            unreachable = false
        } catch let e as ApiError where e.refusedCode != nil {
            unreachable = false
            if !DTStore.shared.enrolled { removed() } else { error = e.message }
        } catch {
            if Task.isCancelled || error is CancellationError || (error as? URLError)?.code == .cancelled { return }
            unreachable = true
            state = DTStore.shared.state
        }
        waitingToSend = !DTStore.shared.queue.isEmpty
        if let why = DTStore.shared.refused {
            DTStore.shared.refused = nil
            notice = "The server didn't accept a change. \(why)"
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
        Api.tryAgain()
        _ = try? await Api.heartbeat()
        if DTStore.shared.state?.holder == nil || !DTStore.shared.enrolled { StillUsing.cancel() }
        await Finder.shared.check()
        WidgetCenter.shared.reloadAllTimelines()
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        StillUsing.register()
        _ = Finder.shared // iOS may have started the app because the device moved: it has to be listening now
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
            Api.tryAgain() // the server just reached us
            if userInfo["hush"] != nil { Finder.shared.clearAlert() }
            await Finder.shared.check(woken: true)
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
