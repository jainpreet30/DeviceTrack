// On a device managed by our MDM, the app may lock the device to itself: nothing else opens until someone
// checks in. Works offline. On any other device this does nothing.
import UIKit

@MainActor
enum SelfLock {
    private static var asking = false

    /// True while the device is held in DeviceTrack, by this app or by the server.
    static var isOn: Bool { UIAccessibility.isGuidedAccessEnabled }

    /// Makes the device match who has it. Safe to call often.
    static func update() {
        guard !asking, UIApplication.shared.applicationState == .active else { return }
        let want = DTStore.shared.enrolled && DTStore.shared.state?.shouldLock == true
        // Only end a lock this app started: the server ends its own.
        guard want ? !isOn : (isOn && DTStore.shared.selfLocked) else { return }
        asking = true
        UIAccessibility.requestGuidedAccessSession(enabled: want) { done in
            Task { @MainActor in
                asking = false
                if done { DTStore.shared.selfLocked = want }
                if want { // couldn't lock: the server does it instead
                    Task { try? await Api.lockState(locked: done) }
                }
                AppModel.shared.held = isOn
                // Someone checked in (or returned it) in the meantime.
                if done, (DTStore.shared.state?.shouldLock == true) != want { update() }
            }
        }
    }
}
