package com.devicetrack

import android.app.AlarmManager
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
import kotlin.concurrent.thread

/**
 * Always-on service (shown as an ongoing notification):
 *  - on every unlock, if nobody is checked in, shows the "Who's using this phone?" screen
 *  - every 15 minutes, also asleep, reports battery/charging so the server knows where the phone is
 *  - listens to the server, and rings when someone is looking for the phone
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
        const val ACTION_FOUND = "com.devicetrack.FOUND"
        private const val ACTION_WAKE = "com.devicetrack.WAKE"
        /** Is the alarm sounding? */
        var ringing = false
            private set
        private const val NOTIF_ID = 1
        private const val PROMPT_ID = 2
        private const val RING_ID = 3
        private const val CH_RING = "ring"
        private const val RETRY_MS = 5 * 60 * 1000L
        private const val RETRY_SOON = 6 // then less often, to spare the battery
        private const val PEEK_MS = 40 * 1000L
        private const val CH_STATUS = "status"
        private const val CH_PROMPT = "prompt"
        private const val HEARTBEAT_MS = 15 * 60 * 1000L
        private const val SNOOZE_MS = 5 * 60 * 1000L
        /** Still in use this long after a return (it couldn't be locked)? Then ask who has it. */
        private const val RETURN_GRACE_MS = 15 * 1000L
        private const val UNLOCK_LOOK_MS = 300L
        private const val UNLOCK_WATCH_MS = 2 * 60 * 1000L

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

    private lateinit var listener: Listener
    private lateinit var ringer: Ringer
    private lateinit var locator: Locator
    /** Wi-Fi is normally off, and on for a moment to hear from the server. */
    private var peeking = false
    private val endPeek = Runnable {
        if (peeking && !ringer.on && locator.id == null) {
            peeking = false
            WifiSwitch.endPeek(this)
        }
    }

    /** Who held the phone the last time we heard from the server (to spot a return). */
    private var lastHolder: String? = null
    private var lastWake = 0L
    /** Set when the phone is returned while in someone's hand: don't ask again until the next unlock, or [RETURN_GRACE_MS]. */
    private var quietUntilUnlock = false

    /** Unlocked with the screen on since the last SCREEN_OFF. */
    private var inHand = false

    private val afterSnooze = Runnable {
        if (isInUse() && !isHeld(prefs.state()) && !snoozed() && !quietUntilUnlock) showCheckIn(prefs.state())
    }

    private val afterReturn = Runnable {
        quietUntilUnlock = false
        if (prefs.enrolled && isInUse() && !isHeld(prefs.state()) && !snoozed()) showCheckIn(prefs.state())
    }

    /** Some phones don't tell us about the unlock: after the screen comes on, look for ourselves. */
    private val watchUnlock = object : Runnable {
        private var until = 0L
        fun begin() {
            until = SystemClock.elapsedRealtime() + UNLOCK_WATCH_MS
            main.removeCallbacks(this)
            main.postDelayed(this, UNLOCK_LOOK_MS)
        }
        override fun run() {
            when {
                inHand -> Unit // already heard about it
                isInUse() -> { foundByUnlock(); onUnlock() }
                SystemClock.elapsedRealtime() < until -> main.postDelayed(this, UNLOCK_LOOK_MS)
            }
        }
    }

    private val unlockReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            android.util.Log.d("DeviceTrack", "broadcast ${intent.action} keyguardLocked=${getSystemService(KeyguardManager::class.java).isKeyguardLocked}")
            when (intent.action) {
                Intent.ACTION_SCREEN_OFF -> onScreenOff()
                Intent.ACTION_USER_PRESENT -> { foundByUnlock(); onUnlock() }
                // Phones with no lock screen (or "Stay awake") may never send USER_PRESENT.
                Intent.ACTION_SCREEN_ON -> if (!getSystemService(KeyguardManager::class.java).isKeyguardLocked) onUnlock() else watchUnlock.begin()
            }
        }
    }

    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            main.postDelayed({
                listener.reconnect()
                if (peeking || prefs.queue.isNotEmpty()) sendHeartbeat()
            }, 2000) // give Wi-Fi a moment to settle
        }
    }

    override fun onCreate() {
        super.onCreate()
        prefs = Prefs(this)
        api = Api(prefs)
        lastHolder = prefs.state()?.holderId
        overlay = CheckInOverlay(this, onPick = ::checkout, onAddName = ::addAndCheckout, onSnooze = ::snooze)
        ringer = Ringer(this, ::rangOut)
        locator = Locator(this, ::located)
        locator.switchBack() // if we were stopped halfway
        createChannels()
        inHand = isInUse()
        val filter = IntentFilter(Intent.ACTION_USER_PRESENT).apply {
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_SCREEN_OFF)
        }
        // Exported: the unlock comes from System UI, which on some phones (Pixel) isn't the system itself and would be
        // filtered out. Safe, because Android lets no ordinary app send these three.
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(unlockReceiver, filter, Context.RECEIVER_EXPORTED)
        else registerReceiver(unlockReceiver, filter)
        listener = Listener(prefs, api) {
            // The phone may only be awake for this answer.
            getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "DeviceTrack:news").acquire(5_000)
            main.post { followServer() }
        }
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(networkCallback)
        WifiSwitch.follow(this)
        main.post { sendHeartbeat() }
        wakeLater()
    }

    /** An alarm, because timers stop while the phone sleeps. */
    private fun wakeAlarm() = PendingIntent.getForegroundService(this, 6, Intent(this, TrackerService::class.java).setAction(ACTION_WAKE),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    private fun wakeLater() = getSystemService(AlarmManager::class.java)
        .setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + HEARTBEAT_MS, wakeAlarm())

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        goForeground(prefs.state())
        if (!prefs.enrolled) {
            stopSelf()
            return START_NOT_STICKY
        }
        when (intent?.action) {
            ACTION_RETURN -> giveBack()
            ACTION_REFRESH -> {
                prefs.state()?.let { applyState(it) } // what was just done in the app, before the network answers
                sendHeartbeat()
            }
            ACTION_IDLE -> {
                // Keeps the phone awake long enough to tell the server.
                getSystemService(PowerManager::class.java)
                    .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "DeviceTrack:idle").acquire(30_000)
                checkIdle(prefs.state())
            }
            ACTION_WAKE -> {
                getSystemService(PowerManager::class.java)
                    .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "DeviceTrack:wake").acquire(PEEK_MS + 10_000)
                wakeLater()
                if (WifiSwitch.peek(this)) { // the rest happens when it's connected
                    peeking = true
                    main.removeCallbacks(endPeek)
                    main.postDelayed(endPeek, PEEK_MS)
                } else {
                    listener.reconnect(onlyIfOld = true)
                    sendHeartbeat()
                }
            }
            ACTION_FOUND -> ringer.end("found")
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
        getSystemService(AlarmManager::class.java).cancel(wakeAlarm())
        listener.stop()
        ringer.end(null)
        locator.stop()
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

    // ---------- ring ----------

    /** Does what the server last said: ring or stop, and Wi-Fi after a return. */
    private fun followServer() {
        val s = prefs.state() ?: return
        WifiSwitch.follow(this)
        if (s.locateId != null && s.locateId != prefs.lastLocate && s.locateId != locator.id &&
            (s.locateId != triedId || SystemClock.elapsedRealtime() >= nextTry)) locator.start(s.locateId)
        when (s.ringId) {
            null -> ringer.end(null)
            prefs.lastRing -> Unit
            else -> {
                prefs.lastRing = s.ringId
                ringing = true
                overlay.dismiss() // it would cover "Found it"; comes back afterwards
                showRingNotification()
                ringer.start()
                reportRing("ringing")
            }
        }
    }

    /** The request that didn't work yet, how often, and when to try again. */
    private var triedId: String? = null
    private var tries = 0
    private var nextTry = 0L
    private val retry = Runnable { followServer() }

    private fun located(answer: org.json.JSONObject) {
        android.util.Log.d("DeviceTrack", "location: ${answer.getString("status")}") // not the place itself
        prefs.locateReport = answer.toString()
        val id = answer.getString("id")
        if (answer.getString("status") == "done") prefs.lastLocate = id
        else {
            // Again and again until it works or the dashboard cancels. While the phone sleeps, at its next 15-minute look.
            tries = if (id == triedId) tries + 1 else 1
            triedId = id
            val wait = if (tries <= RETRY_SOON) RETRY_MS else HEARTBEAT_MS - 30_000
            nextTry = SystemClock.elapsedRealtime() + wait
            main.removeCallbacks(retry)
            main.postDelayed(retry, wait)
        }
        thread { runCatching { api.sendLocation() } } // offline: the listener sends it later
        if (peeking) main.postDelayed(endPeek, 10_000)
    }

    private fun rangOut(why: String?) {
        ringing = false
        android.util.Log.d("DeviceTrack", "ring ended: ${why ?: "stopped"}")
        getSystemService(NotificationManager::class.java).cancel(RING_ID)
        if (why != null) reportRing(why)
        if (peeking) main.postDelayed(endPeek, 10_000) // time to tell the server
        val s = prefs.state()
        if (prefs.enrolled && isInUse() && !isHeld(s) && !snoozed() && !quietUntilUnlock) showCheckIn(s)
    }

    private fun reportRing(state: String) {
        android.util.Log.d("DeviceTrack", "ring: $state")
        prefs.ringReport = "$state ${prefs.lastRing}"
        thread { runCatching { api.sendRingReport() } } // offline: the listener sends it later
    }

    /** With a PIN or fingerprint, an unlock means someone has it in their hand. */
    private fun foundByUnlock() {
        if (ringer.on && getSystemService(KeyguardManager::class.java).isDeviceSecure) ringer.end("found")
    }

    private fun showRingNotification() {
        val open = PendingIntent.getActivity(this, 7, Intent(this, RingActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), PendingIntent.FLAG_IMMUTABLE)
        getSystemService(NotificationManager::class.java).notify(RING_ID, Notification.Builder(this, CH_RING)
            .setSmallIcon(R.drawable.ic_stat)
            .setContentTitle("Someone is looking for this phone")
            .setCategory(Notification.CATEGORY_ALARM)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setContentIntent(open)
            .setFullScreenIntent(open, true) // if Android won't let us open the screen ourselves
            .addAction(Notification.Action.Builder(Icon.createWithResource(this, R.drawable.ic_stat), "Found it", serviceIntent(ACTION_FOUND, 8)).build())
            .build())
    }

    // ---------- check-in ----------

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
                // What's saved, not [fresh]: they may have checked in while we waited.
                if (fresh != null) heard(fromUnlock = true)
            }
        }
    }

    private fun onScreenOff() {
        main.removeCallbacks(watchUnlock)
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
        val returned = api.giveBackIdle(holder)
        ScreenLock.closeApp(this)
        WifiSwitch.returned(this)
        applyState(returned)
        sendHeartbeat()
    }

    /** Sends what's waiting, then says we're here. [tellSaved]: mention it if the server can't be reached. */
    private fun sendHeartbeat(tellSaved: Boolean = false) {
        if (!prefs.enrolled) return
        val inUse = isInUse()
        // A return locks the phone: keep it awake until the server knows.
        val awake = if (prefs.queue.isEmpty()) null else getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "DeviceTrack:send").apply { acquire(30_000) }
        io.execute {
            val sent = runCatching { api.heartbeat(Battery.read(this), inUse) }
                .onFailure { android.util.Log.d("DeviceTrack", "not sent, ${prefs.queue.size} waiting: ${it.message}") }.isSuccess
            main.post {
                if (prefs.enrolled) heard() // offline: what's saved on the phone
                WifiSwitch.afterSync(this)
                if (!sent && tellSaved && prefs.queue.isNotEmpty()) toast("Offline · saved, will send when online")
                if (!prefs.enrolled) refreshNotification(null)
                if (sent && peeking) main.post(endPeek)
                if (awake?.isHeld == true) awake.release()
            }
        }
    }

    /** After talking to the server: show what's true now, and anything it refused. */
    private fun heard(fromUnlock: Boolean = false) {
        if (prefs.refused.isNotEmpty()) lastHolder = null // a refused check-in isn't a return: ask again now
        prefs.state()?.let { applyState(it, fromUnlock) }
        followServer()
        tellRefused()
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

    /** Something saved was turned down later, e.g. the phone is in maintenance. */
    private fun tellRefused() {
        val why = prefs.refused
        if (why.isEmpty()) return
        prefs.refused = ""
        if (overlay.isShowing) overlay.showError("Couldn't check in: $why") else toast("The server didn't accept the last change. $why")
    }

    private fun showCheckIn(state: DtState?) {
        if (ringer.on) return // "Found it" is on the screen; asked right after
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
        checkedIn(api.checkout(user.id, office))
        toast("Checked in: ${user.name}")
    }

    /** Shown at once; the server hears about it next. If it says no, [heard] asks again. */
    private fun checkedIn(s: DtState) {
        overlay.dismiss()
        applyState(s)
        WifiSwitch.checkedIn(this)
        sendHeartbeat(tellSaved = true)
    }

    /** "My name isn't in the list": the server adds the developer, then checks out to them. */
    private fun addAndCheckout(name: String, office: String?) {
        checkedIn(api.checkoutNew(name, office))
        toast("Added you and checked in: $name")
    }

    private fun giveBack() {
        applyState(api.giveBack())
        toast("Device returned")
        ScreenLock.closeAndLock(this)
        sendHeartbeat()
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
        nm.createNotificationChannel(NotificationChannel(CH_RING, "Find this phone", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "Shown while the phone rings because someone is looking for it"
            setSound(null, null) // the alarm itself is louder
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
