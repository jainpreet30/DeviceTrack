package com.devicetrack

import android.os.SystemClock
import android.util.Log
import java.net.HttpURLConnection
import kotlin.concurrent.thread

/**
 * Keeps one request open to the server, so it can tell the phone something at once (ring, say where it is, or the
 * Wi-Fi setting changed, or Wi-Fi has to go on or off). Costs next to nothing while nothing happens: the phone can sleep, and an answer wakes it.
 */
class Listener(private val prefs: Prefs, private val api: Api, private val onRemoved: () -> Unit, private val onNews: () -> Unit) {
    private val lock = Object()
    @Volatile private var stopped = false
    @Volatile private var conn: HttpURLConnection? = null
    @Volatile private var since = 0L
    private var again = false

    private val worker = thread(name = "listener") {
        var pause = FIRST_PAUSE_MS
        while (!stopped) {
            if (prefs.enrolled) try {
                since = SystemClock.elapsedRealtime()
                api.sendRingReport()
                api.sendLocation()
                api.sendWifiReport()
                api.listen { conn = it }
                pause = FIRST_PAUSE_MS
                onNews()
                continue
            } catch (e: Exception) {
                Log.d("DeviceTrack", "listening: ${e.message}")
                if (!prefs.enrolled) onRemoved()
            } finally {
                conn = null
            }
            synchronized(lock) {
                if (!again && !stopped) lock.wait(pause)
                pause = if (again) FIRST_PAUSE_MS else (pause * 2).coerceAtMost(60_000)
                again = false
            }
        }
    }

    /** Connect again now: the network changed. With [onlyIfOld], leave a connection that should still be good. */
    fun reconnect(onlyIfOld: Boolean = false) {
        val c = conn
        if (onlyIfOld && c != null && SystemClock.elapsedRealtime() - since < (Api.LISTEN_S + 30) * 1000L) return
        synchronized(lock) { again = true; lock.notifyAll() }
        if (c != null) thread { runCatching { c.disconnect() } } // closing can touch the network
    }

    fun stop() {
        stopped = true
        reconnect()
    }

    private companion object {
        const val FIRST_PAUSE_MS = 2000L
    }
}
