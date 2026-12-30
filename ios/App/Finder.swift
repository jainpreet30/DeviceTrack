// "Ring phone" and location tracking on the dashboard. A push from the server wakes the app, which then asks the server
// what to do. It also asks whenever it's opened, so a push that never came is made up for.
import AudioToolbox
import AVFoundation
import CoreLocation
import NetworkExtension
import UIKit
import UserNotifications

@MainActor
final class Finder: NSObject, ObservableObject {
    static let shared = Finder()
    nonisolated static let category = "RING"
    nonisolated static let foundAction = "found"

    /// The ring on the screen now, while the app is open. In the background the notification makes the sound.
    @Published private(set) var ringing: String?
    /// The dashboard is tracking where this device is.
    @Published private(set) var tracked = DTStore.shared.tracking != nil
    /// Set up to send its location also when the app isn't open?
    @Published private(set) var locationAllowed = false

    private let siren = Siren()
    private let manager = CLLocationManager()
    private var timeout: Task<Void, Never>?
    /// Rings already answered here, in case the server still has them open.
    private var answered: Set<String> = []
    private var locating = false
    private var best: CLLocation?
    private var watching = false
    private var moving = UIBackgroundTaskIdentifier.invalid
    /// The request last answered, when, and if that worked.
    private var last: (id: String, at: Date, ok: Bool)?

    private override init() {
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyBest
        updateAllowed()
        follow(DTStore.shared.tracking)
    }

    /// Asks the server what it wants. `opened`: someone just opened the app, so they have the phone in their hand.
    /// `woken`: by a push or because the phone moved, so there's something new to tell.
    func check(opened: Bool = false, woken: Bool = false) async {
        guard DTStore.shared.enrolled else { return follow(nil) }
        guard let want = try? await Api.commands() else { return }
        await handle(ring: want.ring, opened: opened)
        follow(want.locate)
        guard let id = want.locate else { return }
        // Tracked until someone stops it: now and then is enough, and it spares the battery.
        let pause: TimeInterval = last?.ok == false ? 60 : woken ? 4 * 60 : 14 * 60
        if let last, last.id == id, last.at.timeIntervalSinceNow > -pause { return }
        await locate(id)
    }

    /// While it's tracked, iOS tells us when the device moved to another place (about 500 m), also when the app isn't
    /// running. That needs "Always". Nothing runs in between.
    private func follow(_ id: String?) {
        if DTStore.shared.tracking != id { DTStore.shared.tracking = id }
        if tracked != (id != nil) { tracked = id != nil }
        guard CLLocationManager.significantLocationChangeMonitoringAvailable() else { return }
        let watch = id != nil && manager.authorizationStatus == .authorizedAlways
        guard watch != watching else { return } // starting again would report a "move" each time
        watching = watch
        if watch { manager.startMonitoringSignificantLocationChanges() } else { manager.stopMonitoringSignificantLocationChanges() }
    }

    /// It moved. iOS gives the app a moment to say so.
    private func moved() async {
        guard !locating else { return }
        endMove()
        let id = UIApplication.shared.beginBackgroundTask {
            MainActor.assumeIsolated { Finder.shared.endMove() }
        }
        moving = id
        Api.tryAgain()
        await check(woken: true)
        if moving == id { endMove() }
    }

    private func endMove() {
        if moving != .invalid { UIApplication.shared.endBackgroundTask(moving) }
        moving = .invalid
    }

    // MARK: ring

    private func handle(ring id: String?, opened: Bool) async {
        guard let id else { return stop() } // stopped on the dashboard
        guard !answered.contains(id) else { return }
        if opened { return await found(id) }
        guard ringing != id else { return }
        if UIApplication.shared.applicationState == .active {
            start(id)
        } else {
            // Without notifications there's no sound: then don't say it's ringing.
            let status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
            guard status == .authorized else { return }
        }
        try? await Api.ringReport(id: id, state: "ringing")
    }

    private func start(_ id: String) {
        stop()
        ringing = id
        siren.start()
        timeout = Task {
            try? await Task.sleep(nanoseconds: 120_000_000_000)
            guard !Task.isCancelled, ringing == id else { return }
            answered.insert(id)
            stop()
            try? await Api.ringReport(id: id, state: "timeout")
        }
    }

    private func stop() {
        timeout?.cancel()
        timeout = nil
        siren.stop()
        if ringing != nil { ringing = nil }
        clearAlert()
    }

    /// "Found it", on the screen or on the notification.
    func found(_ id: String) async {
        answered.insert(id)
        stop()
        // Tried a few times: otherwise the server keeps ringing a phone that's already found.
        for _ in 0..<3 {
            Api.tryAgain()
            if (try? await Api.ringReport(id: id, state: "found")) != nil { return }
            try? await Task.sleep(nanoseconds: 1_500_000_000)
        }
    }

    nonisolated func clearAlert() {
        let center = UNUserNotificationCenter.current()
        center.getDeliveredNotifications { shown in
            let ids = shown.filter { $0.request.content.categoryIdentifier == Finder.category }.map(\.request.identifier)
            if !ids.isEmpty { center.removeDeliveredNotifications(withIdentifiers: ids) }
        }
    }

    // MARK: location

    /// First "While Using", then iOS lets the app ask for "Always". After a "no", only Settings can change it.
    func askForLocation() {
        switch manager.authorizationStatus {
        case .notDetermined: manager.requestWhenInUseAuthorization()
        case .authorizedWhenInUse where !DTStore.shared.askedAlways:
            DTStore.shared.askedAlways = true
            manager.requestAlwaysAuthorization()
        default:
            if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
        }
    }

    private func updateAllowed() {
        locationAllowed = manager.authorizationStatus == .authorizedAlways && manager.accuracyAuthorization == .fullAccuracy
    }

    private func locate(_ id: String) async {
        guard !locating else { return }
        locating = true
        defer { locating = false }
        var answer: [String: Any] = ["id": id]

        let on = await Task.detached { CLLocationManager.locationServicesEnabled() }.value
        let status = manager.authorizationStatus
        let open = UIApplication.shared.applicationState == .active
        guard on else { return await send(answer, "off") }
        guard status == .authorizedAlways || (status == .authorizedWhenInUse && open) else { return await send(answer, "denied") }

        // iOS gives a woken app about 30 seconds: take the best place within 18, or 6 after the first one.
        best = nil
        // Needed when the app isn't open. iOS crashes the app if this is set without the background mode.
        let modes = Bundle.main.object(forInfoDictionaryKey: "UIBackgroundModes") as? [String] ?? []
        manager.allowsBackgroundLocationUpdates = modes.contains("location") && status == .authorizedAlways
        manager.startUpdatingLocation()
        var since = 0
        for _ in 0..<36 {
            try? await Task.sleep(nanoseconds: 500_000_000)
            guard let best else { continue }
            since += 1
            if best.horizontalAccuracy <= 20 || since > 12 { break }
        }
        manager.stopUpdatingLocation()
        manager.allowsBackgroundLocationUpdates = false

        let place = best ?? manager.location
        if let place {
            answer["lat"] = place.coordinate.latitude
            answer["lng"] = place.coordinate.longitude
            answer["accuracy"] = place.horizontalAccuracy
            answer["at"] = place.timestamp.timeIntervalSince1970 * 1000
        }
        if let wifi = await NEHotspotNetwork.fetchCurrent() {
            // iOS leaves out leading zeros: "a:1b:…" is "0a:1b:…".
            answer["bssid"] = wifi.bssid.split(separator: ":").map { $0.count == 1 ? "0\($0)" : String($0) }.joined(separator: ":")
            answer["ssid"] = wifi.ssid
            answer["wifiAt"] = Date().timeIntervalSince1970 * 1000
        }
        // An old place is worth showing, but the server keeps asking.
        let fresh = place.map { $0.timestamp.timeIntervalSinceNow > -600 } ?? false
        await send(answer, fresh ? "done" : "failed")
    }

    private func send(_ answer: [String: Any], _ status: String) async {
        var body = answer
        body["status"] = status
        // Not sent: tried again the next time we look.
        if (try? await Api.sendLocation(body)) != nil, let id = body["id"] as? String { last = (id, Date(), status == "done") }
    }
}

extension Finder: CLLocationManagerDelegate {
    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        Task { @MainActor in
            // The first one is often an old one iOS remembered.
            for l in locations where l.horizontalAccuracy >= 0 && l.timestamp.timeIntervalSinceNow > -30 {
                if best.map({ l.horizontalAccuracy <= $0.horizontalAccuracy }) ?? true { best = l }
            }
            if tracked { await moved() }
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {}

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        Task { @MainActor in
            updateAllowed()
            follow(DTStore.shared.tracking)
        }
    }
}

/// The alarm while the app is open: also heard on mute. Vibrates too, where it can.
@MainActor
private final class Siren {
    private var player: AVAudioPlayer?
    private var shaking: Task<Void, Never>?

    func start() {
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .default, options: [.duckOthers])
        try? session.setActive(true)
        if let url = Bundle.main.url(forResource: "ring", withExtension: "wav") {
            player = try? AVAudioPlayer(contentsOf: url)
            player?.numberOfLoops = -1
            player?.volume = 1
            player?.play()
        }
        UIApplication.shared.isIdleTimerDisabled = true
        shaking = Task {
            while !Task.isCancelled {
                AudioServicesPlaySystemSound(kSystemSoundID_Vibrate)
                try? await Task.sleep(nanoseconds: 1_000_000_000)
            }
        }
    }

    func stop() {
        guard shaking != nil else { return }
        shaking?.cancel()
        shaking = nil
        player?.stop()
        player = nil
        UIApplication.shared.isIdleTimerDisabled = false
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}
