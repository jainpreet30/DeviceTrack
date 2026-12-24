package com.devicetrack

import android.app.ActivityManager
import android.app.admin.DeviceAdminReceiver
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.wifi.WifiManager
import android.os.Handler
import android.os.Looper

/** Android only lets a device admin app lock the screen; this is that admin. */
class LockAdminReceiver : DeviceAdminReceiver() {
    override fun onDisableRequested(context: Context, intent: Intent): CharSequence =
        "This phone will no longer lock when it's returned in DeviceTrack."
}

/** Turns the screen off and locks the phone after a return, so the next person has to unlock it and check in. */
object ScreenLock {
    private fun dpm(ctx: Context) = ctx.getSystemService(DevicePolicyManager::class.java)
    private fun admin(ctx: Context) = ComponentName(ctx, LockAdminReceiver::class.java)

    fun allowed(ctx: Context) = dpm(ctx).isAdminActive(admin(ctx))

    /** Android's own "Activate device admin app?" screen. */
    fun requestIntent(ctx: Context): Intent = Intent(DevicePolicyManager.ACTION_ADD_DEVICE_ADMIN)
        .putExtra(DevicePolicyManager.EXTRA_DEVICE_ADMIN, admin(ctx))
        .putExtra(DevicePolicyManager.EXTRA_ADD_EXPLANATION, "Lets DeviceTrack lock this phone when it's returned, so the next person has to check in.")

    /**
     * After a return: closes the app, goes to the home screen, turns Wi-Fi off, then locks (if that's allowed), so the
     * next unlock doesn't open on DeviceTrack. Waits a moment first, so "Returned" can be read.
     */
    fun closeAndLock(context: Context) {
        val ctx = context.applicationContext
        val main = Handler(Looper.getMainLooper())
        main.postDelayed({
            runCatching { ctx.startActivity(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
            closeApp(ctx)
            WifiSwitch.returned(ctx)
            // Let the home screen come up before the screen goes off.
            main.postDelayed({ if (allowed(ctx)) runCatching { dpm(ctx).lockNow() } }, 500)
        }, 1000)
    }

    fun closeApp(ctx: Context) {
        runCatching { ctx.getSystemService(ActivityManager::class.java).appTasks.forEach { it.finishAndRemoveTask() } }
    }

    fun release(ctx: Context) {
        if (allowed(ctx)) dpm(ctx).removeActiveAdmin(admin(ctx))
    }
}

/** Wi-Fi off once the phone is returned, back on when someone checks in (their check-in needs it to reach the server). */
@Suppress("DEPRECATION") // works because the app targets Android 9 (see build.gradle)
object WifiSwitch {
    private fun wifi(ctx: Context) = ctx.applicationContext.getSystemService(WifiManager::class.java)

    fun returned(ctx: Context) {
        val prefs = Prefs(ctx)
        if (prefs.queue.isNotEmpty()) {
            prefs.wifiOffWhenSent = true
            return
        }
        prefs.wifiOffWhenSent = false
        if (wifi(ctx).isWifiEnabled && runCatching { wifi(ctx).setWifiEnabled(false) }.getOrDefault(false)) prefs.wifiTurnedOff = true
    }

    /** Call after talking to the server: a return made offline may have been sent just now. */
    fun afterSync(ctx: Context) {
        val prefs = Prefs(ctx)
        if (prefs.wifiOffWhenSent && prefs.queue.isEmpty()) {
            if (prefs.state()?.holderId == null) returned(ctx) else prefs.wifiOffWhenSent = false
        }
    }

    fun checkedIn(ctx: Context) {
        val prefs = Prefs(ctx)
        prefs.wifiOffWhenSent = false
        if (!prefs.wifiTurnedOff) return
        prefs.wifiTurnedOff = false
        runCatching { wifi(ctx).setWifiEnabled(true) }
    }
}
