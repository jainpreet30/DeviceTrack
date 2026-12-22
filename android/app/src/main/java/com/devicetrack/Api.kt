package com.devicetrack

import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.BatteryManager
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

data class DtUser(val id: String, val name: String)
data class DtOffice(val id: String, val name: String)

data class DtState(
    val deviceName: String,
    val holderId: String?,
    val holderName: String?,
    val officeName: String?,
    val users: List<DtUser>,
    val offices: List<DtOffice> = emptyList(),
) {
    companion object {
        fun parse(o: JSONObject): DtState {
            val holder = o.optJSONObject("holder")
            val office = o.optJSONObject("office")
            val arr = o.optJSONArray("users") ?: JSONArray()
            val users = (0 until arr.length()).map {
                val u = arr.getJSONObject(it)
                DtUser(u.getString("id"), u.getString("name"))
            }
            return DtState(
                deviceName = o.optJSONObject("device")?.optString("name") ?: "",
                holderId = holder?.optString("id")?.takeIf { it.isNotEmpty() },
                holderName = holder?.optString("name")?.takeIf { it.isNotEmpty() },
                officeName = office?.optString("name")?.takeIf { it.isNotEmpty() },
                users = users,
                offices = o.optJSONArray("offices")?.let { a ->
                    (0 until a.length()).map { DtOffice(a.getJSONObject(it).getString("id"), a.getJSONObject(it).getString("name")) }
                } ?: emptyList(),
            )
        }
    }
}

class ApiException(val code: Int, message: String) : Exception(message)

/** Local settings and the last state the server sent (so the check-in screen can show instantly, even offline). */
class Prefs(ctx: Context) {
    private val sp = ctx.applicationContext.getSharedPreferences("devicetrack", Context.MODE_PRIVATE)

    var serverUrl: String
        get() = sp.getString("serverUrl", "") ?: ""
        set(v) = sp.edit().putString("serverUrl", v).apply()
    var token: String
        get() = sp.getString("token", "") ?: ""
        set(v) = sp.edit().putString("token", v).apply()
    var stateJson: String
        get() = sp.getString("state", "") ?: ""
        set(v) = sp.edit().putString("state", v).apply()
    var snoozeUntil: Long
        get() = sp.getLong("snoozeUntil", 0)
        set(v) = sp.edit().putLong("snoozeUntil", v).apply()
    /** A check-in made while offline, sent when the network is back. */
    var pendingCheckoutUser: String
        get() = sp.getString("pendingCheckout", "") ?: ""
        set(v) = sp.edit().putString("pendingCheckout", v).apply()

    val enrolled: Boolean get() = serverUrl.isNotEmpty() && token.isNotEmpty()

    fun state(): DtState? =
        stateJson.takeIf { it.isNotEmpty() }?.let { runCatching { DtState.parse(JSONObject(it)) }.getOrNull() }

    fun clear() = sp.edit().clear().apply()
}

/** Tiny JSON client for the DeviceTrack server. Call from a background thread. */
class Api(private val prefs: Prefs) {

    private fun call(method: String, path: String, body: JSONObject? = null, auth: Boolean = true, base: String = prefs.serverUrl): JSONObject {
        val conn = URL(base.trimEnd('/') + "/api" + path).openConnection() as HttpURLConnection
        try {
            conn.requestMethod = method
            conn.connectTimeout = 6000
            conn.readTimeout = 8000
            conn.setRequestProperty("Content-Type", "application/json")
            conn.setRequestProperty("Accept", "application/json")
            if (auth) conn.setRequestProperty("Authorization", "Bearer ${prefs.token}")
            if (body != null) {
                conn.doOutput = true
                conn.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader()?.use { it.readText() } ?: ""
            if (code !in 200..299) {
                if (code == 401 && auth) prefs.token = "" // device was removed on the server: enroll again
                val msg = runCatching { JSONObject(text).getString("error") }.getOrDefault("Server error ($code)")
                throw ApiException(code, msg)
            }
            return if (text.isBlank()) JSONObject() else JSONObject(text)
        } finally {
            conn.disconnect()
        }
    }

    /** Saves and returns the state from a response. */
    private fun keep(o: JSONObject): DtState {
        prefs.stateJson = o.toString()
        return DtState.parse(o)
    }

    fun enroll(serverUrl: String, enrollKey: String, name: String, model: String, manufacturer: String, osVersion: String, hardwareId: String): DtState {
        val body = JSONObject()
            .put("enrollKey", enrollKey).put("platform", "android").put("name", name)
            .put("model", model).put("manufacturer", manufacturer).put("osVersion", osVersion)
            .put("hardwareId", hardwareId)
        val res = call("POST", "/enroll", body, auth = false, base = serverUrl)
        prefs.serverUrl = serverUrl.trimEnd('/')
        prefs.token = res.getString("token")
        return keep(res.getJSONObject("state"))
    }

    fun state(): DtState = keep(call("GET", "/state"))
    fun unlock(battery: Battery): DtState = keep(call("POST", "/unlock", battery.json()))
    fun heartbeat(battery: Battery): DtState = keep(call("POST", "/heartbeat", battery.json()))
    fun checkout(userId: String): DtState = keep(call("POST", "/checkout", JSONObject().put("userId", userId)))
    /** [officeId]: where the phone is being left ("I left it in 411"), or null to not say. */
    fun giveBack(officeId: String? = null): DtState =
        keep(call("POST", "/return", JSONObject().apply { if (officeId != null) put("office", officeId) }))
    /** Adds the developer if their name is new (reuses it otherwise), then checks out to them. */
    fun checkoutNew(name: String): DtState = keep(call("POST", "/checkout-new", JSONObject().put("name", name)))
}

data class Battery(val level: Int?, val charging: Boolean?) {
    fun json(): JSONObject = JSONObject().apply {
        level?.let { put("battery", it) }
        charging?.let { put("charging", it) }
    }

    companion object {
        fun read(ctx: Context): Battery {
            val i = ctx.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED)) ?: return Battery(null, null)
            val level = i.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
            val scale = i.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
            val plugged = i.getIntExtra(BatteryManager.EXTRA_PLUGGED, -1)
            return Battery(
                level = if (level >= 0 && scale > 0) level * 100 / scale else null,
                charging = if (plugged >= 0) plugged != 0 else null,
            )
        }
    }
}
