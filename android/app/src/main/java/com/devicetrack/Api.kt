package com.devicetrack

import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.SharedPreferences
import android.os.BatteryManager
import android.os.Build
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.time.Instant
import java.util.UUID

/** [office] and [project]: the ids they picked at their last check-in. */
data class DtUser(val id: String, val name: String, val office: String? = null, val project: String? = null)
data class DtOffice(val id: String, val name: String)
data class DtProject(val id: String, val name: String)

data class DtState(
    val deviceName: String,
    val holderId: String?,
    val holderName: String?,
    /** When they checked in (epoch ms). */
    val holderSince: Long?,
    val officeId: String?,
    val officeName: String?,
    val users: List<DtUser>,
    val offices: List<DtOffice> = emptyList(),
    /** Not used for this long: the phone returns itself. 0 = never. Set on the server (AUTO_RETURN_HOURS). */
    val autoReturnMs: Long = 0,
    /** Who returned it last. Preselected at the next check-in. */
    val lastHolderId: String? = null,
    /** Set while the dashboard wants this phone to ring. A new id for each time. */
    val ringId: String? = null,
    /** Turn Wi-Fi off after a return? Set per phone on the dashboard. */
    val wifiOff: Boolean = false,
    /** Wi-Fi goes off this long after a return. Normally at once. */
    val wifiOffMs: Long = 0,
    /** Set while the dashboard tracks where this phone is, until someone stops it there. A new id asks for a fresh place now. */
    val locateId: String? = null,
    /** What the phone may be used for; picking one is optional. Null: the server is too old to know projects. */
    val projects: List<DtProject>? = null,
    val canAddProjects: Boolean = false,
    /** What the holder uses it for. */
    val project: DtProject? = null,
    /** Set while the dashboard wants Wi-Fi switched on or off. A new id for each time. */
    val wifiId: String? = null,
    val wifiOn: Boolean = false,
) {
    /** Is there anything to pick? */
    val hasProjects: Boolean get() = projects != null && (projects.isNotEmpty() || canAddProjects)

    companion object {
        fun parse(o: JSONObject): DtState {
            val holder = o.optJSONObject("holder")
            val office = o.optJSONObject("office")
            val arr = o.optJSONArray("users") ?: JSONArray()
            val users = (0 until arr.length()).map {
                val u = arr.getJSONObject(it)
                DtUser(u.getString("id"), u.getString("name"), if (u.isNull("office")) null else u.getString("office"),
                    if (u.isNull("project")) null else u.getString("project"))
            }
            fun project(p: JSONObject) = DtProject(p.getString("id"), p.getString("name"))
            val wifi = o.optJSONObject("wifi")
            return DtState(
                deviceName = o.optJSONObject("device")?.optString("name") ?: "",
                holderId = holder?.optString("id")?.takeIf { it.isNotEmpty() },
                holderName = holder?.optString("name")?.takeIf { it.isNotEmpty() },
                holderSince = holder?.optString("since")?.let { runCatching { Instant.parse(it).toEpochMilli() }.getOrNull() },
                officeId = office?.optString("id")?.takeIf { it.isNotEmpty() },
                officeName = office?.optString("name")?.takeIf { it.isNotEmpty() },
                users = users,
                offices = o.optJSONArray("offices")?.let { a ->
                    (0 until a.length()).map { DtOffice(a.getJSONObject(it).getString("id"), a.getJSONObject(it).getString("name")) }
                } ?: emptyList(),
                autoReturnMs = (o.optDouble("autoReturnHours", 2.0) * 3600_000).toLong(),
                lastHolderId = if (o.isNull("lastHolderId")) null else o.getString("lastHolderId"),
                ringId = if (o.isNull("ring")) null else o.getString("ring"),
                wifiOff = o.optBoolean("wifiOffAfterReturn"),
                wifiOffMs = (o.optDouble("wifiOffMinutes", 0.0) * 60_000).toLong(),
                locateId = if (o.isNull("locate")) null else o.getString("locate"),
                projects = o.optJSONArray("projects")?.let { a -> (0 until a.length()).map { project(a.getJSONObject(it)) } },
                canAddProjects = o.optBoolean("canAddProjects"),
                project = holder?.optJSONObject("project")?.let(::project),
                wifiId = wifi?.getString("id"),
                wifiOn = wifi?.optBoolean("on") == true,
            )
        }
    }
}

/** Longest text per field: the same numbers as the server (server/src/limits.js). */
object Limits {
    const val PERSON = 40
    const val DEVICE = 60
    const val PROJECT = 30
    const val OTHER = 200

    /** Letters in any language, numbers, spaces and . ' ( ) - but no emoji or symbols. Same rule as the server. */
    fun validName(s: String) = NAME.matches(s) && s.any { it.isLetter() }
    private val NAME = Regex("[\\p{L}\\p{M}\\p{N} .'’()-]+")
}

/** The server understood the request and said no. Being offline (or a broken answer) is an IOException. */
class ApiException(val code: Int, message: String) : Exception(message)

/** A check-out or return, kept on the phone until the server has it. */
data class PendingAction(
    val path: String,
    val userId: String? = null,
    val name: String? = null,
    val office: String? = null,
    /** "idle": nobody used the phone, so it returned itself. */
    val reason: String? = null,
    val at: Long = System.currentTimeMillis(),
    val id: String = UUID.randomUUID().toString(),
    /** The project's id, "" for none, or null to not say. A new one goes by name. */
    val projectId: String? = null,
    val projectName: String? = null,
) {
    fun json(): JSONObject = JSONObject().put("path", path).putOpt("userId", userId).putOpt("name", name)
        .putOpt("office", office).putOpt("reason", reason).put("at", at).put("id", id)
        .putOpt("projectId", projectId).putOpt("projectName", projectName)

    /**
     * What the server gets: how long ago it happened, so the phone's clock doesn't have to be right, and the id, so an
     * action that's sent again because the answer got lost counts once.
     */
    fun body(): JSONObject = JSONObject().putOpt("userId", userId).putOpt("name", name).putOpt("office", office)
        .putOpt("reason", reason).put("agoMs", (System.currentTimeMillis() - at).coerceAtLeast(0))
        .put("actionId", id).putOpt("projectId", projectId).putOpt("projectName", projectName)

    companion object {
        fun parse(o: JSONObject): PendingAction {
            fun s(k: String) = if (o.isNull(k)) null else o.getString(k)
            return PendingAction(o.getString("path"), s("userId"), s("name"), s("office"), s("reason"), o.getLong("at"), o.getString("id"),
                s("projectId"), s("projectName"))
        }
    }
}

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
    /** When the server last said how things are. What's shown may be older than what's true. */
    var confirmedAt: Long
        get() = sp.getLong(KEY_CONFIRMED, 0)
        set(v) = sp.edit().putLong(KEY_CONFIRMED, v).apply()
    /** Check-outs and returns the server doesn't have yet, oldest first. */
    var queue: List<PendingAction>
        get() = runCatching {
            val a = JSONArray(sp.getString(KEY_QUEUE, "[]"))
            (0 until a.length()).map { PendingAction.parse(a.getJSONObject(it)) }
        }.getOrDefault(emptyList())
        set(v) {
            sp.edit().putString(KEY_QUEUE, JSONArray(v.map { it.json() }).toString()).commit() // on disk before we go on
        }
    /** Why the server refused something that was saved offline, to tell the user once. */
    var refused: String
        get() = sp.getString("refused", "") ?: ""
        set(v) = sp.edit().putString("refused", v).apply()

    /** DeviceTrack switched Wi-Fi off after a return, so it switches it back on at the next check-in. */
    var wifiTurnedOff: Boolean
        get() = sp.getBoolean("wifiTurnedOff", false)
        set(v) = sp.edit().putBoolean("wifiTurnedOff", v).apply()
    /** Returned: Wi-Fi goes off at this time, once the server knows about the return. 0 = not planned. */
    var wifiOffAt: Long
        get() = sp.getLong("wifiOffAt", 0)
        set(v) = sp.edit().putLong("wifiOffAt", v).apply()
    /** The phone is being tracked, so Wi-Fi stays on. */
    var wifiForTracking: Boolean
        get() = sp.getBoolean("wifiForTracking", false)
        set(v) = sp.edit().putBoolean("wifiForTracking", v).apply()

    /** Switched off from the dashboard, since when (0 = no). Stays off until the dashboard or a check-in turns it on. */
    var wifiHeldOff: Long
        get() = sp.getLong("wifiHeldOff", 0)
        set(v) = sp.edit().putLong("wifiHeldOff", v).apply()
    /** The last Wi-Fi request this phone carried out. */
    var lastWifi: String
        get() = sp.getString("lastWifi", "") ?: ""
        set(v) = sp.edit().putString("lastWifi", v).apply()
    /** How that went ("done <id>"), until the server knows. */
    var wifiReport: String
        get() = sp.getString("wifiReport", "") ?: ""
        set(v) = sp.edit().putString("wifiReport", v).apply()

    /** The last ring this phone acted on, so it doesn't ring twice for one click. */
    var lastRing: String
        get() = sp.getString("lastRing", "") ?: ""
        set(v) = sp.edit().putString("lastRing", v).apply()
    /** How that went ("found <id>"), until the server knows. */
    var ringReport: String
        get() = sp.getString("ringReport", "") ?: ""
        set(v) = sp.edit().putString("ringReport", v).apply()

    /** Where the phone was last, while it's tracked, until the server has it. */
    var locateReport: String
        get() = sp.getString("locateReport", "") ?: ""
        set(v) = sp.edit().putString("locateReport", v).apply()

    /** We switched location on to answer, and it has to go off again. Saved, in case the app is stopped in between. */
    var locationTurnedOn: Boolean
        get() = sp.getBoolean("locationTurnedOn", false)
        set(v) = sp.edit().putBoolean("locationTurnedOn", v).commit().let { }

    fun listen(l: SharedPreferences.OnSharedPreferenceChangeListener) = sp.registerOnSharedPreferenceChangeListener(l)
    fun unlisten(l: SharedPreferences.OnSharedPreferenceChangeListener) = sp.unregisterOnSharedPreferenceChangeListener(l)

    val enrolled: Boolean get() = serverUrl.isNotEmpty() && token.isNotEmpty()

    fun state(): DtState? =
        stateJson.takeIf { it.isNotEmpty() }?.let { runCatching { DtState.parse(JSONObject(it)) }.getOrNull() }

    fun clear() = sp.edit().clear().apply()

    companion object {
        const val KEY_QUEUE = "queue"
        const val KEY_CONFIRMED = "confirmedAt"
    }
}

/**
 * Tiny JSON client for the DeviceTrack server. Call from a background thread.
 *
 * Check-outs and returns never wait for the server: they're saved on the phone, shown straight away, and sent
 * in order before the next request that gets through. Ask the service to send them (ACTION_REFRESH).
 */
class Api(ctx: Context, private val prefs: Prefs) {
    private val ctx = ctx.applicationContext
    private val appVersion by lazy { runCatching { this.ctx.packageManager.getPackageInfo(this.ctx.packageName, 0).versionName }.getOrNull() }

    /** Sent along with every request, so the dashboard knows how this phone is doing. */
    private fun info(waiting: Int) = JSONObject().put("app", appVersion).put("os", Build.VERSION.RELEASE).put("pending", waiting)
        .put("wifi", WifiSwitch.state(ctx)).put("mobile", MobileData.state(ctx)).put("protection", Protection.level(ctx)).toString()

    private fun call(method: String, path: String, body: JSONObject? = null, auth: Boolean = true, base: String = prefs.serverUrl,
                     readMs: Int = 8000, waiting: Int = prefs.queue.size, onOpen: (HttpURLConnection) -> Unit = {}): JSONObject {
        val conn = URL(base.trimEnd('/') + "/api" + path).openConnection() as HttpURLConnection
        try {
            conn.requestMethod = method
            conn.connectTimeout = 6000
            conn.readTimeout = readMs
            onOpen(conn)
            conn.setRequestProperty("Content-Type", "application/json")
            conn.setRequestProperty("Accept", "application/json")
            if (auth) {
                conn.setRequestProperty("Authorization", "Bearer ${prefs.token}")
                conn.setRequestProperty("X-DT-Info", info(waiting))
            }
            if (body != null) {
                conn.doOutput = true
                conn.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader()?.use { it.readText() } ?: ""
            if (code !in 200..299) {
                // Only the server's own "no" counts. A Wi-Fi login page or a crashed server is like being offline.
                val msg = runCatching { JSONObject(text).getString("error") }.getOrNull()
                if (msg == null || (code >= 500 && auth)) throw IOException(msg ?: "Server error ($code)")
                if (code == 401 && auth) prefs.token = "" // device was removed on the server: enroll again
                throw ApiException(code, msg)
            }
            return try { JSONObject(text) } catch (e: JSONException) { throw IOException("Not a DeviceTrack answer", e) }
        } finally {
            conn.disconnect()
        }
    }

    /** Saves the state from a response, with whatever still has to be sent on top. [sent]: the action it answers. */
    private fun keep(o: JSONObject, sent: String? = null): DtState = synchronized(SAVED) {
        val waiting = prefs.queue.filter { it.id != sent }
        prefs.stateJson = o.toString()
        prefs.confirmedAt = System.currentTimeMillis()
        waiting.forEach { applyLocally(it) }
        if (sent != null) prefs.queue = waiting
        prefs.state()!!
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

    /** Saves the action and returns what the phone shows from now on. Quick: doesn't touch the network. */
    private fun perform(a: PendingAction): DtState = synchronized(SAVED) {
        applyLocally(a)
        prefs.queue = prefs.queue + a
        prefs.state()!!
    }

    /** Sends saved actions in order. Throws IOException if offline. Call with [LOCK] held. */
    private fun flush() {
        var refused = false
        while (true) {
            val a = prefs.queue.firstOrNull() ?: break
            try {
                keep(call("POST", a.path, a.body(), waiting = prefs.queue.size - 1), sent = a.id)
            } catch (e: ApiException) {
                if (e.code == 401) throw e // removed on the server; keep them in case it's enrolled again
                synchronized(SAVED) { prefs.queue = prefs.queue.filter { it.id != a.id } }
                prefs.refused = listOfNotNull(a.name, e.message).joinToString(": ")
                refused = true
            }
        }
        if (refused) runCatching { keep(call("GET", "/state")) }
    }

    /** Updates the saved state the way the server will. */
    private fun applyLocally(a: PendingAction) {
        val s = prefs.stateJson.takeIf { it.isNotEmpty() }?.let { JSONObject(it) } ?: JSONObject()
        fun list(key: String) = (s.optJSONArray(key) ?: JSONArray()).let { l -> (0 until l.length()).map { l.getJSONObject(it) } }
        fun project(user: JSONObject?): Any {
            val p = when {
                a.projectName != null -> list("projects").find { it.optString("name").equals(a.projectName, ignoreCase = true) }
                    ?: JSONObject().put("id", NEW + a.projectName).put("name", a.projectName).also { s.put("projects", JSONArray(list("projects") + it)) }
                a.projectId.isNullOrEmpty() -> null
                else -> list("projects").find { it.optString("id") == a.projectId }
            } ?: return JSONObject.NULL
            user?.put("project", p.getString("id"))
            return p
        }
        if (a.path == "/project") {
            val holder = s.optJSONObject("holder")
            val same = if (a.userId != null) holder?.optString("id") == a.userId else holder?.optString("name").equals(a.name, ignoreCase = true)
            if (holder != null && same) holder.put("project", project(list("users").find { it.optString("id") == holder.optString("id") }))
        } else if (a.path == "/return") {
            s.optJSONObject("holder")?.let { s.put("lastHolderId", it.optString("id")) }
            s.put("holder", JSONObject.NULL)
        } else {
            val users = list("users")
            val user = users.find { if (a.userId != null) it.optString("id") == a.userId else it.optString("name").equals(a.name, ignoreCase = true) }
                ?: JSONObject().put("id", a.userId ?: (NEW + a.name)).put("name", a.name ?: "?").also { s.put("users", JSONArray(users + it)) }
            if (a.office != null) user.put("office", a.office)
            s.put("holder", JSONObject().put("id", user.getString("id")).put("name", user.getString("name"))
                .put("since", Instant.ofEpochMilli(a.at).toString()).put("project", project(user)))
        }
        list("offices").find { it.optString("id") == a.office }?.let { s.put("office", it) }
        prefs.stateJson = s.toString()
    }

    fun state(): DtState = synchronized(LOCK) { flush(); keep(call("GET", "/state")) }
    fun unlock(battery: Battery): DtState = synchronized(LOCK) { flush(); keep(call("POST", "/unlock", battery.json())) }
    fun heartbeat(battery: Battery, inUse: Boolean = false): DtState =
        synchronized(LOCK) { flush(); keep(call("POST", "/heartbeat", battery.json().put("inUse", inUse))) }
    /** [officeId] and [project]: where they are and what it's for. The server remembers both for their next check-in. */
    fun checkout(userId: String, officeId: String? = null, project: DtProject? = null): DtState =
        // Someone added while offline has no server id yet: go by name.
        if (userId.startsWith(NEW)) checkoutNew(userId.removePrefix(NEW), officeId, project)
        else perform(PendingAction("/checkout", userId = userId, office = officeId, projectId = idOf(project), projectName = nameOf(project)))
    /** [officeId]: where the phone is being left ("I left it in 411"), or null to not say. */
    fun giveBack(officeId: String? = null): DtState = perform(PendingAction("/return", office = officeId))
    /** Nobody used it for hours. Names the holder, so the server ignores it if someone else has the phone by then. */
    fun giveBackIdle(holderId: String): DtState = perform(
        if (holderId.startsWith(NEW)) PendingAction("/return", name = holderId.removePrefix(NEW), reason = "idle")
        else PendingAction("/return", userId = holderId, reason = "idle"))
    /** Adds the developer if their name is new (reuses it otherwise), then checks out to them. */
    fun checkoutNew(name: String, officeId: String? = null, project: DtProject? = null): DtState =
        perform(PendingAction("/checkout-new", name = name, office = officeId, projectId = idOf(project), projectName = nameOf(project)))
    /** The holder uses it for something else now, or (null) for nothing in particular. */
    fun setProject(project: DtProject?): DtState? {
        val holder = prefs.state()?.holderId ?: return null
        val isNew = holder.startsWith(NEW)
        return perform(PendingAction("/project", userId = if (isNew) null else holder, name = if (isNew) holder.removePrefix(NEW) else null,
            projectId = idOf(project), projectName = nameOf(project)))
    }

    private fun isNew(p: DtProject?) = p?.id?.startsWith(NEW) == true
    private fun idOf(p: DtProject?) = if (isNew(p)) null else p?.id.orEmpty()
    private fun nameOf(p: DtProject?) = if (isNew(p)) p?.name else null

    /**
     * Waits until the server has something new for this phone, or a few minutes. Doesn't hold up other requests.
     * Throws when offline.
     */
    fun listen(onOpen: (HttpURLConnection) -> Unit) {
        val s = prefs.state()
        // Who we think has it, so we hear at once when that changes elsewhere. Not while the server still has to hear from us.
        val holder = if (prefs.queue.isEmpty()) "&holder=" + java.net.URLEncoder.encode(s?.holderId.orEmpty(), "UTF-8") else ""
        val res = call("GET", "/commands?wait=$LISTEN_S&ring=${s?.ringId.orEmpty()}&wifiOff=${if (s?.wifiOff == true) 1 else 0}&locate=${s?.locateId.orEmpty()}&wifi=${s?.wifiId.orEmpty()}$holder",
            readMs = (LISTEN_S + 20) * 1000, onOpen = onOpen)
        synchronized(SAVED) {
            val saved = prefs.stateJson.takeIf { it.isNotEmpty() }?.let { JSONObject(it) } ?: return
            for (k in listOf("ring", "wifiOffAfterReturn", "locate", "wifi")) if (res.has(k)) saved.put(k, res.get(k))
            prefs.stateJson = saved.toString()
        }
        // Returned or given to someone on the dashboard or in chat: get the whole story.
        if (holder.isNotEmpty() && res.has("holder") && res.optString("holder") != s?.holderId.orEmpty()) state()
    }

    /** Tells the server how the last ring is going, if it doesn't know yet. */
    fun sendRingReport() = synchronized(REPORT) {
        val r = prefs.ringReport
        if (r.isEmpty()) return
        val (state, id) = r.split(" ")
        call("POST", "/ring", JSONObject().put("id", id).put("state", state))
        if (prefs.ringReport == r) prefs.ringReport = ""
    }

    /** Sends where the phone is, if the server asked and doesn't know yet. */
    fun sendLocation() = synchronized(REPORT) {
        val r = prefs.locateReport
        if (r.isEmpty()) return
        call("POST", "/location", JSONObject(r))
        if (prefs.locateReport == r) prefs.locateReport = ""
    }

    fun sendWifi(id: String, status: String) { call("POST", "/wifi", JSONObject().put("id", id).put("status", status)) }

    /** Tells the server how switching Wi-Fi went, if it doesn't know yet. */
    fun sendWifiReport() = synchronized(REPORT) {
        val r = prefs.wifiReport
        if (r.isEmpty()) return
        val (status, id) = r.split(" ")
        sendWifi(id, status)
        if (prefs.wifiReport == r) prefs.wifiReport = ""
    }

    companion object {
        /** A project that isn't on the server yet; it's added when they check in. */
        fun newProject(name: String) = DtProject(NEW + name, name)
        /** How long the server may keep us waiting, in seconds. */
        const val LISTEN_S = 240
        private val REPORT = Any()
        /** One request at a time across the app and the service, so actions are sent once and in order. */
        private val LOCK = Any()
        /** Guards the saved state and queue. Never held during a request, so nobody waits for the network. */
        private val SAVED = Any()
        private const val NEW = "new:"
    }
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
