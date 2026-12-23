package com.devicetrack

import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import android.widget.Toast
import java.util.concurrent.Executors

/**
 * Always-on service (shown as an ongoing notification):
 *  - on every unlock, if nobody is checked in, shows the "Who's using this phone?" screen
 *  - every 15 minutes, reports battery/charging so the server knows where the phone is
 *  - when the network comes back, sends check-outs and returns made while offline
 *  - when nobody has used the phone for 2 hours, returns it
 *  - the notification shows who has the phone, with a "Return device" button
 */
class TrackerService : Service() {

    companion object {
        const val ACTION_RETURN = "com.devicetrack.RETURN"
        const val ACTION_REFRESH = "com.devicetrack.REFRESH"
        const val ACTION_CHECK_IN = "com.devicetrack.CHECK_IN"
        const val ACTION_IDLE = "com.devicetrack.IDLE"
        private const val NOTIF_ID = 1
        private const val PROMPT_ID = 2
        private const val CH_STATUS = "status"
        private const val CH_PROMPT = "prompt"
        private const val HEARTBEAT_MS = 15 * 60 * 1000L
        private const val SNOOZE_MS = 5 * 60 * 1000L
        /** Still in use this long after a return (it couldn't be locked)? Then ask who has it. */
        private const val RETURN_GRACE_MS = 15 * 1000L

        fun start(ctx: Context, action: String? = null) {
            val i = Intent(ctx, TrackerService::class.java).setAction(action)
            ctx.startForegroundService(i)
        }

        fun stop(ctx: Context) {
            ctx.stopService(Intent(ctx, TrackerService::class.java))
        }
    }

    private lateinit var prefs: Prefs
    private lateinit var api: Api
    private lateinit var overlay: CheckInOverlay
    private val main = Handler(Looper.getMainLooper())
    private val io = Executors.newSingleThreadExecutor()

    private val heartbeat = object : Runnable {
        override fun run() {
            sendHeartbeat()
            main.postDelayed(this, HEARTBEAT_MS)
        }
    }

    /** Who held the phone the last time we heard from the server (to spot a return). */
    private var lastHolder: String? = null
    private var lastWake = 0L
    /** Set when the phone is returned while in someone's hand: don't ask again until the next unlock, or [RETURN_GRACE_MS]. */
    private var quietUntilUnlock = false

    /** Unlocked with the screen on since the last SCREEN_OFF. */
    private var inHand = false
    private var idleReturning = false

    private val afterSnooze = Runnable {
        if (isInUse() && !isHeld(prefs.state()) && !snoozed() && !quietUntilUnlock) showCheckIn(prefs.state())
    }

    private val afterReturn = Runnable {
        quietUntilUnlock = false
        if (prefs.enrolled && isInUse() && !isHeld(prefs.state()) && !snoozed()) showCheckIn(prefs.state())
    }

    private val unlockReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            android.util.Log.d("DeviceTrack", "broadcast ${intent.action} keyguardLocked=${getSystemService(KeyguardManager::class.java).isKeyguardLocked}")
            when (intent.action) {
                Intent.ACTION_SCREEN_OFF -> onScreenOff()
                Intent.ACTION_USER_PRESENT -> onUnlock()
                // Phones with no lock screen (or "Stay awake") may never send USER_PRESENT.
                Intent.ACTION_SCREEN_ON -> if (!getSystemService(KeyguardManager::class.java).isKeyguardLocked) onUnlock()
            }
        }
    }

    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            if (prefs.queue.isNotEmpty()) main.postDelayed({ sendHeartbeat() }, 2000) // give Wi-Fi a moment to settle
        }
    }

    override fun onCreate() {
        super.onCreate()
        prefs = Prefs(this)
        api = Api(prefs)
        lastHolder = prefs.state()?.holderId
        overlay = CheckInOverlay(this, onPick = ::checkout, onAddName = ::addAndCheckout, onSnooze = ::snooze)
        createChannels()
        inHand = isInUse()
        val filter = IntentFilter(Intent.ACTION_USER_PRESENT).apply {
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_SCREEN_OFF)
        }
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(unlockReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
        else registerReceiver(unlockReceiver, filter)
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(networkCallback)
        main.post(heartbeat)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        goForeground(prefs.state())
        if (!prefs.enrolled) {
            stopSelf()
            return START_NOT_STICKY
        }
        when (intent?.action) {
            ACTION_RETURN -> giveBack()
            ACTION_REFRESH -> sendHeartbeat()
            ACTION_IDLE -> {
                // Keeps the phone awake long enough to tell the server.
                getSystemService(PowerManager::class.java)
                    .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "DeviceTrack:idle").acquire(30_000)
                checkIdle(prefs.state())
            }
            ACTION_CHECK_IN -> {
                prefs.snoozeUntil = 0
                showCheckIn(prefs.state())
            }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        runCatching { unregisterReceiver(unlockReceiver) }
        runCatching { getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(networkCallback) }
        main.removeCallbacksAndMessages(null)
        overlay.dismiss()
        io.shutdown()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    // ---------- events ----------

    private fun snoozed() = System.currentTimeMillis() < prefs.snoozeUntil

    private fun isHeld(s: DtState?) = s?.holderId != null

    /** Screen on and unlocked: someone is holding the phone right now. */
    private fun isInUse() = getSystemService(PowerManager::class.java).isInteractive &&
        !getSystemService(KeyguardManager::class.java).isKeyguardLocked

    private fun onUnlock() {
        if (!prefs.enrolled) return
        inHand = true
        val now = SystemClock.elapsedRealtime()
        if (now - lastWake < 2000) return // SCREEN_ON and USER_PRESENT can both fire for one unlock
        lastWake = now
        quietUntilUnlock = false
        // Show instantly from the cached state, then confirm with the server.
        val cached = prefs.state()
        android.util.Log.d("DeviceTrack", "unlock held=${isHeld(cached)} snoozed=${snoozed()}")
        if (!isHeld(cached) && !snoozed()) showCheckIn(cached)
        io.execute {
            val fresh = runCatching { api.unlock(Battery.read(this)) }.getOrNull()
            main.post {
                if (fresh != null) applyState(fresh, fromUnlock = true)
                tellRefused()
            }
        }
    }

    private fun onScreenOff() {
        if (inHand) Idle.used(this)
        inHand = false
        if (prefs.enrolled) checkIdle(prefs.state())
    }

    /** Returns the phone if nobody used it for long enough; otherwise makes sure we look again when that's due. */
    private fun checkIdle(s: DtState?) {
        Idle.holder(this, s?.holderName)
        val holder = s?.holderId
        if (holder == null || s.autoReturnMs <= 0 || isInUse()) {
            Idle.cancel(this) // in use: SCREEN_OFF starts the countdown
            return
        }
        val left = s.autoReturnMs - Idle.forMs(this)
        if (left > 0) return Idle.checkIn(this, left)
        if (idleReturning) return
        idleReturning = true
        io.execute {
            val result = runCatching { api.giveBackIdle(holder) }
            main.post {
                idleReturning = false
                result.onSuccess {
                    ScreenLock.closeApp(this)
                    if (it.holderId == null) WifiSwitch.returned(this)
                    applyState(it)
                }.onFailure { android.util.Log.w("DeviceTrack", "idle return: ${it.message}") } // tried again at the next heartbeat
            }
        }
    }

    private fun sendHeartbeat() {
        if (!prefs.enrolled) return
        val inUse = isInUse()
        io.execute {
            // Offline: go by what's saved on the phone (it may just have been returned).
            val s = runCatching { api.heartbeat(Battery.read(this), inUse) }.getOrNull() ?: prefs.state()
            main.post {
                if (s != null && prefs.enrolled) applyState(s)
                WifiSwitch.afterSync(this)
                tellRefused()
                if (!prefs.enrolled) refreshNotification(null)
            }
        }
    }

    /**
     * One place that reacts to the server's answer:
     *  - someone has it: hide the screen and forget any "quick look"
     *  - it was just returned (from the phone, chat or dashboard): forget the "quick look" so the
     *    next person is asked at the next unlock. The app locks the phone on a return; if it is still
     *    in use after a few seconds, ask then, so returning it is never a way around check-in
     *  - nobody has it and nobody snoozed: ask whoever is using it
     */
    private fun applyState(s: DtState, fromUnlock: Boolean = false) {
        val justReturned = lastHolder != null && s.holderId == null
        android.util.Log.d("DeviceTrack", "state holder=${s.holderId} justReturned=$justReturned fromUnlock=$fromUnlock inUse=${isInUse()} quiet=$quietUntilUnlock showing=${overlay.isShowing}")
        lastHolder = s.holderId
        if (s.holderId != null) {
            prefs.snoozeUntil = 0
            main.removeCallbacks(afterSnooze)
            overlay.dismiss()
            getSystemService(NotificationManager::class.java).cancel(PROMPT_ID)
        } else {
            if (justReturned) {
                prefs.snoozeUntil = 0
                main.removeCallbacks(afterSnooze)
                if (!fromUnlock) {
                    quietUntilUnlock = true
                    main.removeCallbacks(afterReturn)
                    main.postDelayed(afterReturn, RETURN_GRACE_MS)
                }
            }
            when {
                overlay.isShowing -> overlay.show(s)
                isInUse() && !isHeld(s) && !snoozed() && !quietUntilUnlock -> showCheckIn(s)
            }
        }
        refreshNotification(s)
        checkIdle(s)
    }

    /** Something saved offline was turned down later, e.g. the phone is in maintenance. */
    private fun tellRefused() {
        val why = prefs.refused
        if (why.isEmpty()) return
        prefs.refused = ""
        toast("The server didn't accept a saved check-out. $why")
    }

    /** Added to messages while the server hasn't got the latest yet. */
    private fun savedNote() = if (prefs.queue.isEmpty()) "" else " · saved, will send when online"

    private fun showCheckIn(state: DtState?) {
        android.util.Log.d("DeviceTrack", "showCheckIn canDraw=${Settings.canDrawOverlays(this)}")
        if (Settings.canDrawOverlays(this)) {
            overlay.show(state)
        } else {
            // No overlay permission: fall back to a heads-up notification.
            val open = PendingIntent.getActivity(
                this, 3,
                Intent(this, MainActivity::class.java).putExtra(MainActivity.EXTRA_CHECK_IN, true)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            val n = Notification.Builder(this, CH_PROMPT)
                .setSmallIcon(R.drawable.ic_stat)
                .setContentTitle("Who's using this phone?")
                .setContentText("Tap to check in with your name.")
                .setContentIntent(open)
                .setAutoCancel(true)
                .build()
            getSystemService(NotificationManager::class.java).notify(PROMPT_ID, n)
        }
    }

    private fun checkout(user: DtUser, office: String?) {
        io.execute {
            val result = runCatching { api.checkout(user.id, office) }
            main.post {
                result.onSuccess {
                    overlay.dismiss()
                    getSystemService(NotificationManager::class.java).cancel(PROMPT_ID)
                    applyState(it)
                    WifiSwitch.checkedIn(this)
                    toast("Checked in: ${user.name}${savedNote()}")
                }.onFailure {
                    overlay.showError("Couldn't check in: ${it.message}") // e.g. phone is in maintenance
                }
            }
        }
    }

    /** "My name isn't in the list": the server adds the developer, then checks out to them. */
    private fun addAndCheckout(name: String, office: String?) {
        io.execute {
            val result = runCatching { api.checkoutNew(name, office) }
            main.post {
                result.onSuccess {
                    overlay.dismiss()
                    getSystemService(NotificationManager::class.java).cancel(PROMPT_ID)
                    applyState(it)
                    WifiSwitch.checkedIn(this)
                    toast("Added you and checked in: ${it.holderName ?: name}${savedNote()}")
                }.onFailure {
                    overlay.showError(it.message ?: "The server refused that name.")
                }
            }
        }
    }

    private fun giveBack() {
        io.execute {
            val result = runCatching { api.giveBack() }
            main.post {
                result.onSuccess {
                    toast("Device returned${savedNote()}")
                    applyState(it)
                    ScreenLock.closeAndLock(this)
                }.onFailure { toast("Couldn't return: ${it.message}") }
            }
        }
    }

    private fun snooze() {
        prefs.snoozeUntil = System.currentTimeMillis() + SNOOZE_MS
        overlay.dismiss()
        main.removeCallbacks(afterSnooze)
        main.postDelayed(afterSnooze, SNOOZE_MS + 1000)
    }

    private fun toast(msg: String) = Toast.makeText(this, msg, Toast.LENGTH_SHORT).show()

    // ---------- notification ----------

    private fun createChannels() {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CH_STATUS, "Device status", NotificationManager.IMPORTANCE_LOW).apply {
            description = "Shows who has this phone"
            setShowBadge(false)
        })
        nm.createNotificationChannel(NotificationChannel(CH_PROMPT, "Check-in reminders", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "Asks who is using the phone when nobody is checked in"
        })
    }

    private fun goForeground(state: DtState?) {
        val n = buildNotification(state)
        if (Build.VERSION.SDK_INT >= 34) startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        else startForeground(NOTIF_ID, n)
    }

    private fun refreshNotification(state: DtState?) {
        getSystemService(NotificationManager::class.java).notify(NOTIF_ID, buildNotification(state))
    }

    private fun serviceIntent(action: String, code: Int) = PendingIntent.getService(
        this, code, Intent(this, TrackerService::class.java).setAction(action),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    private fun returnIntent() = PendingIntent.getActivity(
        this, 4,
        Intent(this, MainActivity::class.java).putExtra(MainActivity.EXTRA_RETURN, true)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    private fun buildNotification(state: DtState?): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val b = Notification.Builder(this, CH_STATUS)
            .setSmallIcon(R.drawable.ic_stat)
            .setOngoing(true)
            .setShowWhen(false)
            .setContentIntent(open)
        val icon = Icon.createWithResource(this, R.drawable.ic_stat)
        when {
            !prefs.enrolled -> b.setContentTitle("DeviceTrack is not set up").setContentText("Open the app to enroll this phone.")
            state?.holderName != null -> {
                b.setContentTitle("Checked out: ${state.holderName}")
                    .setContentText(listOfNotNull(state.deviceName.ifEmpty { null }, state.officeName ?: "Away from office").joinToString(" · "))
                    // Opens a small "Where are you leaving it?" picker (offices) in the app.
                    .addAction(Notification.Action.Builder(icon, "Return device", returnIntent()).build())
                    .addAction(Notification.Action.Builder(icon, "Switch user", serviceIntent(ACTION_CHECK_IN, 2)).build())
            }
            else -> {
                b.setContentTitle("Not checked out")
                    .setContentText("${state?.officeName ?: "Location unknown"} · tap Check in if you're using it")
                    .addAction(Notification.Action.Builder(icon, "Check in", serviceIntent(ACTION_CHECK_IN, 2)).build())
            }
        }
        return b.build()
    }
}
