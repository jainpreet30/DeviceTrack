package com.devicetrack

import android.annotation.SuppressLint
import android.app.ActivityManager
import android.app.AlarmManager
import android.app.PendingIntent
import android.app.admin.DeviceAdminReceiver
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.os.UserManager
import android.provider.Settings
import android.telephony.TelephonyManager
import kotlin.concurrent.thread

/** Android only lets a device admin app lock the screen; this is that admin. */
class LockAdminReceiver : DeviceAdminReceiver() {
    override fun onDisableRequested(context: Context, intent: Intent): CharSequence =
        "This phone will no longer lock when it's returned in DeviceTrack, and the app can be uninstalled."

    override fun onEnabled(context: Context, intent: Intent) {
        Protection.apply(context)
        if (Prefs(context).state()?.locateId != null) Protection.keepReachable(context, true) // already tracked
    }
}

/**
 * Keeps DeviceTrack from being uninstalled. An ordinary app can't: with "Lock the phone when returned" allowed, Android
 * only asks for one more step first. Made "device owner" over USB (android/protect-from-uninstall.ps1), it's blocked.
 */
object Protection {
    private fun dpm(ctx: Context) = ctx.getSystemService(DevicePolicyManager::class.java)
    fun isOwner(ctx: Context) = dpm(ctx).isDeviceOwnerApp(ctx.packageName)
    fun level(ctx: Context) = if (isOwner(ctx)) "owner" else if (ScreenLock.allowed(ctx)) "admin" else "none"

    /** Blocks uninstalling, and force stop and "clear data" from Android 11. */
    fun apply(ctx: Context) = set(ctx, true)

    private fun set(ctx: Context, on: Boolean) {
        if (!isOwner(ctx)) return
        val admin = ComponentName(ctx, LockAdminReceiver::class.java)
        runCatching { dpm(ctx).setUninstallBlocked(admin, ctx.packageName, on) }
        if (Build.VERSION.SDK_INT >= 30) runCatching { dpm(ctx).setUserControlDisabledPackages(admin, if (on) listOf(ctx.packageName) else emptyList()) }
    }

    /**
     * While the phone is tracked: nobody can turn on airplane mode, or turn mobile data off. Needs device owner.
     * Mobile data that's off can't be switched on by any app, so then its settings stay open.
     */
    fun keepReachable(ctx: Context, on: Boolean) {
        if (!isOwner(ctx)) return
        val admin = ComponentName(ctx, LockAdminReceiver::class.java)
        fun block(what: String, yes: Boolean) = runCatching {
            if (yes) dpm(ctx).addUserRestriction(admin, what) else dpm(ctx).clearUserRestriction(admin, what)
        }
        if (Build.VERSION.SDK_INT >= 28) block(UserManager.DISALLOW_AIRPLANE_MODE, on)
        block(UserManager.DISALLOW_CONFIG_MOBILE_NETWORKS, on && MobileData.state(ctx) == "on")
    }

    /** Only offered once an admin removed the phone on the dashboard. Being device owner again needs USB again. */
    @Suppress("DEPRECATION")
    fun giveUp(ctx: Context) {
        set(ctx, false)
        keepReachable(ctx, false)
        runCatching { dpm(ctx).clearDeviceOwnerApp(ctx.packageName) }
    }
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
     * After a return: closes the app, goes to the home screen, starts the countdown for Wi-Fi, then locks (if that's allowed), so the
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
        // A device owner stays one: it could only be made one again over USB.
        if (allowed(ctx) && !Protection.isOwner(ctx)) runCatching { dpm(ctx).removeActiveAdmin(admin(ctx)) }
    }
}

/** Reaches the server where there's no Wi-Fi. Android lets no ordinary app switch it on, so we only look, and ask people to. */
object MobileData {
    /** on, off, airplane or no_sim. Null: can't tell, e.g. while the SIM waits for its PIN. */
    @SuppressLint("MissingPermission") // ACCESS_NETWORK_STATE is enough, and the app has it
    fun state(ctx: Context): String? = runCatching {
        val tm = ctx.getSystemService(TelephonyManager::class.java)
        @Suppress("DEPRECATION")
        val sims = (0 until tm.phoneCount).map { tm.getSimState(it) }
        when {
            sims.all { it == TelephonyManager.SIM_STATE_ABSENT } -> "no_sim" // also a tablet without a SIM slot
            Settings.Global.getInt(ctx.contentResolver, Settings.Global.AIRPLANE_MODE_ON, 0) == 1 -> "airplane"
            sims.none { it == TelephonyManager.SIM_STATE_READY } -> null
            else -> if (tm.isDataEnabled) "on" else "off"
        }
    }.getOrNull()

    /** Where a person can turn it on. */
    fun settings() = Intent(if (Build.VERSION.SDK_INT >= 29) Settings.Panel.ACTION_INTERNET_CONNECTIVITY else Settings.ACTION_WIRELESS_SETTINGS)
}

/**
 * Wi-Fi normally stays on after a return, so the phone can be found. With that switched off on the dashboard it goes
 * off at once, on for a moment every 15 minutes ([peek]), and back on when someone checks in (their check-in needs it to reach the server).
 *
 * It doesn't matter how the phone became free (returned on it, on the dashboard or in chat) or when this was switched on:
 * [follow] starts the countdown whenever a free phone should have its Wi-Fi off and hasn't.
 *
 * While the dashboard tracks the phone, Wi-Fi stays on whatever else was set. When that ends, it goes off again.
 *
 * The dashboard can also switch it off itself ([holdOff]). Every 15 minutes it's then on for a moment ([peek]).
 */
@Suppress("DEPRECATION") // works because the app targets Android 9 (see build.gradle)
object WifiSwitch {
    private fun wifi(ctx: Context) = ctx.applicationContext.getSystemService(WifiManager::class.java)
    /** Wi-Fi is on, but only for a moment. */
    @Volatile private var peeking = false
    /** When we last switched it off: for a moment, Android still says it's on. */
    @Volatile private var offAt = 0L
    private const val SETTLE_MS = 15_000L
    private const val RETRY_MS = 15 * 60_000L

    /** For the dashboard: connected, on (not connected) or off. "Off" too while it's only on for a moment. */
    fun state(ctx: Context): String {
        val prefs = Prefs(ctx)
        val on = wifi(ctx).isWifiEnabled
        if (prefs.wifiHeldOff > 0) {
            // Someone turned it on themselves. (Right after switching it off, Android still says "on" for a moment.)
            if (on && !peeking && System.currentTimeMillis() - prefs.wifiHeldOff > 15_000) prefs.wifiHeldOff = 0 else return "off"
        }
        if (prefs.wifiTurnedOff && peeking) return "off"
        val cm = ctx.getSystemService(ConnectivityManager::class.java)
        return when {
            cm.getNetworkCapabilities(cm.activeNetwork)?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true -> "connected"
            on -> "on"
            else -> "off"
        }
    }

    /** Keep it on from now on. */
    fun letGo(ctx: Context) {
        val prefs = Prefs(ctx)
        prefs.wifiHeldOff = 0
        prefs.wifiTurnedOff = false
        stopCountdown(ctx)
    }

    /** Off until the dashboard or a check-in turns it on. */
    fun holdOff(ctx: Context): Boolean {
        val prefs = Prefs(ctx)
        prefs.wifiHeldOff = System.currentTimeMillis()
        peeking = false
        return set(ctx, false).also { if (!it) prefs.wifiHeldOff = 0 }
    }

    /** Switches it and waits until Android did. Not on the main thread. */
    fun set(ctx: Context, on: Boolean): Boolean {
        if (!runCatching { wifi(ctx).setWifiEnabled(on) }.getOrDefault(false)) return wifi(ctx).isWifiEnabled == on
        repeat(24) { if (wifi(ctx).isWifiEnabled == on) return true else Thread.sleep(250) }
        return false
    }

    fun returned(ctx: Context) {
        val prefs = Prefs(ctx)
        val s = prefs.state()
        if (s?.wifiOff != true || prefs.wifiHeldOff > 0) return
        if (prefs.wifiTurnedOff && (peeking || !wifi(ctx).isWifiEnabled)) return // it's off already
        prefs.wifiTurnedOff = false
        prefs.wifiOffAt = System.currentTimeMillis() + s.wifiOffMs
        countDown(ctx)
    }

    private fun alarm(ctx: Context) = PendingIntent.getForegroundService(ctx, 9,
        Intent(ctx, TrackerService::class.java).setAction(TrackerService.ACTION_WIFI_OFF), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)

    private fun stopCountdown(ctx: Context) {
        Prefs(ctx).wifiOffAt = 0
        ctx.getSystemService(AlarmManager::class.java).cancel(alarm(ctx))
    }

    /** Turns Wi-Fi off if it's time, or makes sure we look again when it is. Also after a restart. */
    fun countDown(ctx: Context) {
        val prefs = Prefs(ctx)
        if (prefs.wifiOffAt == 0L) return
        val s = prefs.state()
        if (s?.wifiOff != true || s.holderId != null) return stopCountdown(ctx)
        if (s.locateId != null) return // being tracked: [follow] starts it over afterwards
        val left = (prefs.wifiOffAt - System.currentTimeMillis()).coerceAtMost(maxOf(s.wifiOffMs, RETRY_MS)) // the date may have been changed
        if (left > 0) {
            ctx.getSystemService(AlarmManager::class.java)
                .setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + left, alarm(ctx))
            return
        }
        if (prefs.queue.isNotEmpty()) return // the return has to reach the server first: see [afterSync]
        stopCountdown(ctx)
        if (wifi(ctx).isWifiEnabled && prefs.wifiHeldOff == 0L && !prefs.wifiTurnedOff) turnOff(ctx)
    }

    /** Tells the server first, because afterwards the phone may not reach it. Didn't work: tries again 15 minutes later. */
    private fun turnOff(context: Context) {
        val ctx = context.applicationContext
        val prefs = Prefs(ctx)
        prefs.wifiTurnedOff = true
        peeking = true // from now on we say "off"
        val awake = ctx.getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "DeviceTrack:wifiOff").apply { acquire(60_000) }
        thread {
            fun tell() = runCatching { Api(ctx, prefs).heartbeat(Battery.read(ctx)) }
            /** Not checked in, tracked or switched over in the meantime? */
            fun wanted() = prefs.wifiTurnedOff && prefs.wifiHeldOff == 0L &&
                prefs.state().let { it?.wifiOff == true && it.holderId == null && it.locateId == null }
            tell()
            var failed = false
            if (wanted()) {
                offAt = SystemClock.elapsedRealtime()
                val off = set(ctx, false)
                failed = !off && wanted()
                if (off && !wanted() && prefs.wifiHeldOff == 0L) runCatching { wifi(ctx).setWifiEnabled(true) }
            }
            android.util.Log.d("DeviceTrack", "Wi-Fi off after a return: ${if (failed) "failed" else if (wanted()) "done" else "no longer wanted"}")
            if (failed) prefs.wifiOffAt = System.currentTimeMillis() + RETRY_MS
            if (failed || !wanted()) prefs.wifiTurnedOff = false
            peeking = false
            if (failed) tell() // it's still on after all
            Handler(Looper.getMainLooper()).post {
                follow(ctx)
                if (awake.isHeld) awake.release()
            }
        }
    }

    /**
     * What the server said may have changed: a phone that's tracked, or should stay reachable, gets its Wi-Fi back.
     * Tracking goes on after a restart, because what the server said is saved.
     */
    fun follow(ctx: Context) {
        val prefs = Prefs(ctx)
        val s = prefs.state()
        if (s?.locateId != null) {
            if (!prefs.wifiForTracking) android.util.Log.d("DeviceTrack", "tracked: Wi-Fi stays on")
            prefs.wifiForTracking = true
            Protection.keepReachable(ctx, true)
            letGo(ctx)
            if (!wifi(ctx).isWifiEnabled) runCatching { wifi(ctx).setWifiEnabled(true) }
            return
        }
        if (prefs.wifiForTracking) {
            android.util.Log.d("DeviceTrack", "no longer tracked: Wi-Fi as before")
            prefs.wifiForTracking = false
            Protection.keepReachable(ctx, false)
            if (s?.holderId == null) returned(ctx)
        }
        if (s?.holderId != null) {
            // Given to someone on the dashboard or in chat: they need Wi-Fi, and the next return counts again.
            if (prefs.wifiTurnedOff && prefs.wifiHeldOff == 0L) checkedIn(ctx)
        } else if (s?.wifiOff == true) {
            val on = wifi(ctx).isWifiEnabled && !peeking && SystemClock.elapsedRealtime() - offAt > SETTLE_MS
            if (on && prefs.wifiHeldOff == 0L) {
                prefs.wifiTurnedOff = false // on although we turned it off: someone did that by hand
                if (prefs.wifiOffAt == 0L) prefs.wifiOffAt = System.currentTimeMillis() + s.wifiOffMs
            }
        }
        countDown(ctx)
        if (!prefs.wifiTurnedOff || prefs.state()?.wifiOff == true) return
        if (prefs.wifiHeldOff > 0) prefs.wifiTurnedOff = false else checkedIn(ctx)
    }

    /** Wi-Fi is off because we turned it off: on for a moment, to hear if someone is looking for the phone. */
    fun peek(ctx: Context): Boolean {
        val prefs = Prefs(ctx)
        if ((!prefs.wifiTurnedOff && prefs.wifiHeldOff == 0L) || wifi(ctx).isWifiEnabled) return false
        peeking = runCatching { wifi(ctx).setWifiEnabled(true) }.getOrDefault(false)
        return peeking
    }

    fun endPeek(ctx: Context) {
        val prefs = Prefs(ctx)
        // Checked in or switched to stay on in the meantime: leave it on.
        if (prefs.wifiHeldOff > 0 || (prefs.wifiTurnedOff && prefs.state()?.holderId == null)) runCatching { wifi(ctx).setWifiEnabled(false) }
        if (prefs.wifiHeldOff > 0) prefs.wifiHeldOff = System.currentTimeMillis()
        offAt = SystemClock.elapsedRealtime()
        peeking = false
    }

    /** Call after talking to the server: a return made offline may have been sent just now. */
    fun afterSync(ctx: Context) {
        val prefs = Prefs(ctx)
        if (prefs.queue.isEmpty()) countDown(ctx)
    }

    fun checkedIn(ctx: Context) {
        val prefs = Prefs(ctx)
        val off = prefs.wifiTurnedOff || prefs.wifiHeldOff > 0
        letGo(ctx)
        if (!off) return
        runCatching { wifi(ctx).setWifiEnabled(true) }
    }
}
