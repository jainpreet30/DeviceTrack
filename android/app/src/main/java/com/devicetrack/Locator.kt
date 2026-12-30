package com.devicetrack

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import org.json.JSONObject

/**
 * Works out once where the phone is, and which Wi-Fi access point it's on. The service does this now and then while
 * the dashboard tracks the phone, and never otherwise. If location is off and the phone was set up for it over USB, it's switched on
 * for the answer and off again. Main thread only.
 */
class Locator(private val ctx: Context, private val onDone: (JSONObject) -> Unit) {
    companion object {
        private const val MAX_MS = 25_000L
        private const val BETTER_MS = 8_000L // after a first rough place, wait this long for a better one
        private const val GOOD_M = 20f
        private const val SWITCH_MS = 1_500L // for Android to start its location services
        private const val FRESH_MS = 10 * 60_000L // Android's own last place counts as an answer this long
        private const val OLD_MS = 24 * 3600_000L // and is worth mentioning this long

        /** Location is on, or we may switch it on ourselves when the phone is tracked (set up over USB). */
        fun canMeasure(ctx: Context) = isOn(ctx) ||
            ctx.checkSelfPermission(Manifest.permission.WRITE_SECURE_SETTINGS) == PackageManager.PERMISSION_GRANTED

        private fun isOn(ctx: Context): Boolean {
            val lm = ctx.getSystemService(LocationManager::class.java)
            return if (Build.VERSION.SDK_INT >= 28) lm.isLocationEnabled
            else lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER) || lm.isProviderEnabled(LocationManager.GPS_PROVIDER)
        }

        /** Also while the app isn't open: that's when it's asked. */
        fun allowed(ctx: Context): Boolean {
            fun has(p: String) = ctx.checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED
            return has(Manifest.permission.ACCESS_FINE_LOCATION) &&
                (Build.VERSION.SDK_INT < 29 || has(Manifest.permission.ACCESS_BACKGROUND_LOCATION))
        }
    }

    private val main = Handler(Looper.getMainLooper())
    private val lm = ctx.getSystemService(LocationManager::class.java)
    private val awake = ctx.getSystemService(PowerManager::class.java)
        .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "DeviceTrack:locate").apply { setReferenceCounted(false) }
    private val prefs = Prefs(ctx)
    private var best: Location? = null
    private var switchedOn = false

    /** The request being answered. */
    var id: String? = null
        private set

    private val finish = Runnable { end() }
    // All four methods: older Android versions call them.
    private val listener = object : LocationListener {
        override fun onLocationChanged(l: Location) {
            val b = best
            if (b == null) main.postDelayed(finish, BETTER_MS)
            if (b == null || l.accuracy <= b.accuracy) best = l
            if (l.hasAccuracy() && l.accuracy <= GOOD_M) end()
        }
        override fun onProviderEnabled(provider: String) = Unit
        override fun onProviderDisabled(provider: String) = Unit
        @Deprecated("Deprecated in Java")
        override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) = Unit
    }

    @SuppressLint("MissingPermission")
    fun start(request: String) {
        id = request
        best = null
        main.removeCallbacks(finish)
        main.removeCallbacks(ready)
        if (!allowed(ctx)) return done("denied")
        awake.acquire(MAX_MS + 10_000)
        if (isOn()) return measure()
        prefs.locationTurnedOn = true
        if (!switch(true)) {
            prefs.locationTurnedOn = false
            return done("off")
        }
        switchedOn = true
        main.postDelayed(ready, SWITCH_MS)
    }

    private val ready = Runnable { if (isOn()) measure() else done("off") }

    /** Works only with the permission given over USB. */
    @Suppress("DEPRECATION")
    private fun switch(on: Boolean) = runCatching {
        Settings.Secure.putInt(ctx.contentResolver, Settings.Secure.LOCATION_MODE,
            if (on) Settings.Secure.LOCATION_MODE_HIGH_ACCURACY else Settings.Secure.LOCATION_MODE_OFF)
    }.onFailure { android.util.Log.d("DeviceTrack", "location switch: ${it.message?.take(80)}") }.getOrDefault(false)

    /** Off again, if it was off before we needed it. */
    fun switchBack() {
        if (prefs.locationTurnedOn && switch(false)) prefs.locationTurnedOn = false
    }

    @SuppressLint("MissingPermission")
    private fun measure() {
        main.postDelayed(finish, MAX_MS)
        // Wi-Fi and cell towers work indoors, GPS near a window: whichever is best.
        for (p in lm.getProviders(true)) {
            if (p != LocationManager.PASSIVE_PROVIDER) runCatching { lm.requestLocationUpdates(p, 0L, 0f, listener, Looper.getMainLooper()) }
        }
    }

    fun stop() {
        main.removeCallbacks(finish)
        main.removeCallbacks(ready)
        runCatching { lm.removeUpdates(listener) }
        switchBack()
        switchedOn = false
        if (awake.isHeld) awake.release()
        id = null
    }

    private fun isOn() = isOn(ctx)

    @SuppressLint("MissingPermission")
    private fun end() {
        if (id == null) return
        val place = best ?: lm.allProviders.mapNotNull { runCatching { lm.getLastKnownLocation(it) }.getOrNull() }
            .filter { System.currentTimeMillis() - it.time < OLD_MS }.maxByOrNull { it.time }
        done(if (place != null && System.currentTimeMillis() - place.time < FRESH_MS) "done" else "failed", place)
    }

    private fun done(status: String, place: Location? = null) {
        val o = JSONObject().put("id", id).put("status", status).put("switchedOn", switchedOn)
        if (place != null) {
            o.put("lat", place.latitude).put("lng", place.longitude).put("at", place.time)
            if (place.hasAccuracy()) o.put("accuracy", place.accuracy.toDouble())
        }
        if (status == "done" || status == "failed") runCatching {
            @Suppress("DEPRECATION")
            val w = ctx.applicationContext.getSystemService(WifiManager::class.java).connectionInfo
            // Android gives this made-up address when it won't tell.
            if (w?.bssid != null && w.bssid != "02:00:00:00:00:00") {
                o.put("bssid", w.bssid).put("ssid", w.ssid.removeSurrounding("\"")).put("wifiAt", System.currentTimeMillis())
            }
        }
        stop()
        onDone(o)
    }
}
