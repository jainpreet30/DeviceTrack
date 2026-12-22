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
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.widget.Toast
import java.util.concurrent.Executors

/**
 * Always-on service (shown as an ongoing notification):
 *  - on every unlock, if nobody is checked in, shows the "Who's using this phone?" screen
 *  - every 15 minutes, reports battery/charging so the server knows where the phone is
 *  - the notification shows who has the phone, with a "Return device" button
 */
class TrackerService : Service() {

    companion object {
        const val ACTION_RETURN = "com.devicetrack.RETURN"
        const val ACTION_REFRESH = "com.devicetrack.REFRESH"
        const val ACTION_CHECK_IN = "com.devicetrack.CHECK_IN"
        private const val NOTIF_ID = 1
        private const val PROMPT_ID = 2
        private const val CH_STATUS = "status"
        private const val CH_PROMPT = "prompt"
        private const val HEARTBEAT_MS = 15 * 60 * 1000L
        private const val SNOOZE_MS = 5 * 60 * 1000L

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

    private val afterSnooze = Runnable {
        val unlockedAndOn = getSystemService(PowerManager::class.java).isInteractive &&
            !getSystemService(KeyguardManager::class.java).isKeyguardLocked
        if (unlockedAndOn && prefs.state()?.holderId == null) showCheckIn(prefs.state())
    }

    private val unlockReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.action == Intent.ACTION_USER_PRESENT) onUnlock()
        }
    }

    override fun onCreate() {
        super.onCreate()
        prefs = Prefs(this)
        api = Api(prefs)
        overlay = CheckInOverlay(this, onPick = ::checkout, onSnooze = ::snooze)
        createChannels()
        val filter = IntentFilter(Intent.ACTION_USER_PRESENT)
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(unlockReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
        else registerReceiver(unlockReceiver, filter)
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
            ACTION_CHECK_IN -> {
                prefs.snoozeUntil = 0
                showCheckIn(prefs.state())
            }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        runCatching { unregisterReceiver(unlockReceiver) }
        main.removeCallbacksAndMessages(null)
        overlay.dismiss()
        io.shutdown()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    // ---------- events ----------

    private fun snoozed() = System.currentTimeMillis() < prefs.snoozeUntil

    private fun onUnlock() {
        if (!prefs.enrolled) return
        // Show instantly from the cached state, then confirm with the server.
        val cached = prefs.state()
        if (cached?.holderId == null && !snoozed()) showCheckIn(cached)
        io.execute {
            flushPendingCheckout()
            val fresh = runCatching { api.unlock(Battery.read(this)) }.getOrNull()
            main.post {
                if (fresh == null) return@post
                if (fresh.holderId != null) overlay.dismiss()
                else if (!snoozed()) showCheckIn(fresh)
                refreshNotification(fresh)
            }
        }
    }

    private fun sendHeartbeat() {
        if (!prefs.enrolled) return
        io.execute {
            flushPendingCheckout()
            val s = runCatching { api.heartbeat(Battery.read(this)) }.getOrNull()
            main.post {
                if (s != null) {
                    if (s.holderId != null) overlay.dismiss() else if (overlay.isShowing) overlay.show(s)
                    refreshNotification(s)
                }
                if (!prefs.enrolled) refreshNotification(null)
            }
        }
    }

    private fun flushPendingCheckout() {
        val pending = prefs.pendingCheckoutUser
        if (pending.isEmpty()) return
        runCatching { api.checkout(pending) }.onSuccess { prefs.pendingCheckoutUser = "" }
            .onFailure { if (it is ApiException) prefs.pendingCheckoutUser = "" } // rejected by server: drop it
    }

    private fun showCheckIn(state: DtState?) {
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

    private fun checkout(user: DtUser) {
        io.execute {
            val result = runCatching { api.checkout(user.id) }
            main.post {
                overlay.dismiss()
                getSystemService(NotificationManager::class.java).cancel(PROMPT_ID)
                result.onSuccess {
                    refreshNotification(it)
                    toast("Checked out to ${user.name}")
                }.onFailure {
                    if (it is ApiException) {
                        toast("Couldn't check in: ${it.message}")
                    } else {
                        prefs.pendingCheckoutUser = user.id // offline: send it later
                        toast("Offline — will check in ${user.name} when back online")
                    }
                }
            }
        }
    }

    private fun giveBack() {
        io.execute {
            val result = runCatching { api.giveBack() }
            main.post {
                result.onSuccess {
                    refreshNotification(it)
                    toast("Device returned")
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
                    .addAction(Notification.Action.Builder(icon, "Return device", serviceIntent(ACTION_RETURN, 1)).build())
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
