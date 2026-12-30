// What iOS doesn't let an app do by itself: notice that the phone isn't used, and lock it.
import UIKit
import UserNotifications

/// iOS never tells an app when the phone is used, so before the server returns it for lack of use, ask.
/// Opening DeviceTrack, its Shortcuts actions, or an answer to this notification all count as use.
enum StillUsing {
    static let id = "still-using"

    static func register() {
        let yes = UNNotificationAction(identifier: "yes", title: "Still using it", options: [])
        UNUserNotificationCenter.current().setNotificationCategories([
            UNNotificationCategory(identifier: id, actions: [yes], intentIdentifiers: [], options: []),
            UNNotificationCategory(identifier: Finder.category, actions: [
                UNNotificationAction(identifier: Finder.foundAction, title: "Found it", options: []),
            ], intentIdentifiers: [], options: []),
        ])
    }

    /// Call when the phone was just used: starts the countdown again, or stops it when nobody has the phone.
    static func restart(_ state: DTState) {
        cancel()
        let limit = (state.autoReturnHours ?? 0) * 3600
        guard let holder = state.holder, limit > 0 else { return }
        let content = UNMutableNotificationContent()
        content.title = "Still using this \(DT.kind)?"
        content.body = "\(holder.name) has it. Tap to keep it, or it will be marked as returned soon."
        content.sound = .default
        content.categoryIdentifier = id
        let ask = max(1, limit - min(600, limit / 4)) // 10 minutes before
        let trigger = UNTimeIntervalNotificationTrigger(timeInterval: ask, repeats: false)
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: content, trigger: trigger))
    }

    static func cancel() {
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [id])
        center.removeDeliveredNotifications(withIdentifiers: [id])
    }
}

/// Locking the phone and switching Wi-Fi are only possible in the Shortcuts app, so this runs two shortcuts
/// the user makes once (see "Set up" in the app). Off until they turn it on.
@MainActor
enum LockShortcut {
    static let returned = "DeviceTrack Return"
    static let checkedIn = "DeviceTrack Check In"

    static func afterReturn() {
        // Managed: the app locks the device itself, and the server needs Wi-Fi to reach it.
        guard DTStore.shared.lockAfterReturn, DTStore.shared.state?.lockWhenFree != true else { return }
        DTStore.shared.wifiTurnedOff = DTStore.shared.returnTurnsWifiOff
        Task {
            // Let the return screen close first, and the return reach the server: Wi-Fi may go off. Offline: not long.
            for i in 0..<12 where i < 4 || !DTStore.shared.queue.isEmpty { try? await Task.sleep(nanoseconds: 250_000_000) }
            run(returned, comeBack: false)
        }
    }

    /// If the return turned Wi-Fi off: on again, then back to DeviceTrack, which sends anything that was waiting.
    static func afterCheckIn() {
        guard DTStore.shared.lockAfterReturn, DTStore.shared.wifiTurnedOff else { return }
        DTStore.shared.wifiTurnedOff = false
        run(checkedIn, comeBack: true)
    }

    private static func run(_ name: String, comeBack: Bool) {
        var c = URLComponents()
        c.scheme = "shortcuts"
        c.host = comeBack ? "x-callback-url" : "run-shortcut"
        if comeBack { c.path = "/run-shortcut" }
        c.queryItems = [URLQueryItem(name: "name", value: name)]
        if comeBack {
            for key in ["x-success", "x-cancel", "x-error"] {
                c.queryItems?.append(URLQueryItem(name: key, value: "devicetrack://back"))
            }
        }
        if let url = c.url { UIApplication.shared.open(url) }
    }
}
