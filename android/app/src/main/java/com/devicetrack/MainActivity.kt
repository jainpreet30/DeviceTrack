package com.devicetrack

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.text.InputType
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import kotlin.concurrent.thread

/**
 * Setup + status screen. First run: enroll the phone with the server. After that: shows who has it,
 * lets you check in / return, and walks through the permissions the unlock screen needs.
 */
class MainActivity : Activity() {

    companion object {
        const val EXTRA_CHECK_IN = "checkIn"
        const val EXTRA_RETURN = "return"
    }

    private lateinit var prefs: Prefs
    private lateinit var api: Api
    private lateinit var content: LinearLayout

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = Prefs(this)
        api = Api(prefs)
        content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(16), dp(20), dp(32))
        }
        setContentView(ScrollView(this).apply { addView(content) })
        if (prefs.enrolled) TrackerService.start(this)
    }

    override fun onResume() {
        super.onResume()
        render()
        if (prefs.enrolled) refresh()
        if (intent?.getBooleanExtra(EXTRA_CHECK_IN, false) == true) {
            intent.removeExtra(EXTRA_CHECK_IN)
            pickDeveloper()
        }
        if (intent?.getBooleanExtra(EXTRA_RETURN, false) == true) {
            intent.removeExtra(EXTRA_RETURN)
            returnDevice(fromNotification = true)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
    }

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    private fun render() {
        content.removeAllViews()
        if (prefs.enrolled) renderStatus() else renderEnroll()
    }

    // ---------- first-run enrollment ----------

    private fun renderEnroll() {
        heading("Set up this test phone")
        text("Enter the DeviceTrack server address and the enrollment key (ask whoever runs DeviceTrack).")
        val server = field("Server URL, e.g. https://devicetrack.example.com", prefs.serverUrl, InputType.TYPE_TEXT_VARIATION_URI)
        val key = field("Enrollment key", "", InputType.TYPE_TEXT_VARIATION_PASSWORD)
        val defaultName = "${Build.MANUFACTURER.replaceFirstChar { it.uppercase() }} ${Build.MODEL}".trim()
        val name = field("Device name shown in chat", defaultName, InputType.TYPE_TEXT_FLAG_CAP_WORDS)
        val status = text("")
        button("Enroll this phone") {
            val url = server.text.toString().trim().let { if (it.startsWith("http")) it else "https://$it" }
            status.text = "Enrolling…"
            thread {
                val hwId = Settings.Secure.getString(contentResolver, Settings.Secure.ANDROID_ID) ?: ""
                val result = runCatching {
                    api.enroll(url, key.text.toString().trim(), name.text.toString().trim(), Build.MODEL, Build.MANUFACTURER, Build.VERSION.RELEASE, hwId)
                }
                runOnUiThread {
                    result.onSuccess {
                        TrackerService.start(this)
                        render()
                    }.onFailure { status.text = "Couldn't enroll: ${it.message}" }
                }
            }
        }
    }

    // ---------- status + permissions ----------

    private fun renderStatus() {
        val s = prefs.state()
        heading(s?.deviceName?.ifEmpty { null } ?: "This phone")
        val who = if (s?.holderName != null) "Checked out to ${s.holderName}" else "Not checked out"
        text(who, size = 20f, bold = true)
        text(s?.officeName ?: "Not on an office network")

        row {
            button("Check in", it) { pickDeveloper() }
            if (s?.holderId != null) button("Return device", it) { returnDevice() }
        }

        heading("Setup checklist")
        text("These keep the check-in screen working. Each one only needs doing once.", size = 14f)

        val overlayOk = Settings.canDrawOverlays(this)
        check("Show the check-in screen after unlock", overlayOk, "Allow \"Display over other apps\"") {
            startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName")))
        }

        if (Build.VERSION.SDK_INT >= 33) {
            val notifOk = checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
            check("Status notification", notifOk, "Allow notifications") {
                requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
            }
        }

        val batteryOk = getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)
        check("Keep running in the background", batteryOk, "Turn off battery optimization") {
            startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
        }

        val oem = Build.MANUFACTURER.lowercase()
        if (listOf("xiaomi", "redmi", "poco", "oppo", "realme", "vivo", "oneplus", "huawei", "honor", "samsung").any { oem.contains(it) }) {
            text(
                "${Build.MANUFACTURER} phones can stop background apps on their own. In App info, allow " +
                    "Autostart / “Allow background activity”, and set battery usage to “Unrestricted”.",
                size = 14f,
            )
            button("Open app info") {
                startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
            }
        }

        heading("Server")
        text(prefs.serverUrl, size = 14f)
        button("Unenroll this phone") {
            AlertDialog.Builder(this)
                .setMessage("Remove this phone's DeviceTrack setup? You can enroll it again later.")
                .setPositiveButton("Unenroll") { _, _ ->
                    TrackerService.stop(this)
                    prefs.clear()
                    render()
                }
                .setNegativeButton("Cancel", null)
                .show()
        }
    }

    private fun refresh() {
        thread {
            val r = runCatching { api.state() }
            runOnUiThread {
                r.onFailure { if (!prefs.enrolled) render() }
                if (r.isSuccess) render()
            }
        }
    }

    /** Ask which office the phone is being left in, then return it. */
    private fun returnDevice(fromNotification: Boolean = false) {
        val done = { if (fromNotification) finish() }
        val offices = prefs.state()?.offices.orEmpty()
        if (offices.isEmpty()) {
            act(onDone = done) { api.giveBack() }
            return
        }
        AlertDialog.Builder(this)
            .setTitle("Where are you leaving it?")
            .setItems(offices.map { it.name }.toTypedArray()) { _, i -> act(onDone = done) { api.giveBack(offices[i].id) } }
            .setNegativeButton("Cancel") { _, _ -> done() }
            .setOnCancelListener { done() }
            .show()
    }

    private fun pickDeveloper() {
        val s = prefs.state()
        // The person who already has the phone isn't offered again.
        val users = s?.users.orEmpty().filter { it.id != s?.holderId }.sortedBy { it.name.lowercase() }
        if (users.isEmpty()) {
            AlertDialog.Builder(this).setMessage("Couldn't load the developer list. Check the network, or add your name.")
                .setPositiveButton("Add my name") { _, _ -> addMyName() }
                .setNegativeButton("Close", null).show()
            refresh()
            return
        }
        var picked = -1
        AlertDialog.Builder(this)
            .setTitle(s?.holderName?.let { "Who's taking it from $it?" } ?: "Who's using this phone?")
            .setSingleChoiceItems(users.map { it.name }.toTypedArray(), -1) { _, i -> picked = i }
            .setPositiveButton("Check out") { _, _ -> if (picked >= 0) act { api.checkout(users[picked].id) } }
            .setNeutralButton("My name isn't listed") { _, _ -> addMyName() }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun addMyName() {
        val input = EditText(this).apply {
            hint = "Your full name"
            setSingleLine()
            inputType = android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_FLAG_CAP_WORDS
        }
        val wrap = android.widget.FrameLayout(this).apply { setPadding(dp(20), dp(8), dp(20), 0); addView(input) }
        AlertDialog.Builder(this)
            .setTitle("Add your name")
            .setView(wrap)
            .setPositiveButton("Add me and check out") { _, _ ->
                val name = input.text.toString().trim().replace(Regex("\\s+"), " ")
                if (name.length >= 2) act { api.checkoutNew(name) }
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    /** Run a server call in the background, then redraw. */
    private fun act(onDone: () -> Unit = {}, block: () -> DtState) {
        thread {
            val r = runCatching(block)
            runOnUiThread {
                TrackerService.start(this, TrackerService.ACTION_REFRESH)
                r.onSuccess { s ->
                    render()
                    if (s.holderId == null) Toast.makeText(this, "Returned${s.officeName?.let { " · $it" } ?: ""}", Toast.LENGTH_SHORT).show()
                    onDone()
                }.onFailure {
                    render()
                    AlertDialog.Builder(this).setMessage("Didn't work: ${it.message}").setPositiveButton("OK", null).show()
                }
            }
        }
    }

    // ---------- tiny view helpers ----------

    private fun heading(t: String) = text(t, size = 22f, bold = true).apply { setPadding(0, dp(20), 0, dp(6)) }

    private fun text(t: String, size: Float = 16f, bold: Boolean = false, into: ViewGroup = content) =
        TextView(this).apply {
            text = t
            textSize = size
            if (bold) typeface = Typeface.DEFAULT_BOLD
            setPadding(0, dp(4), 0, dp(4))
            into.addView(this)
        }

    private fun field(hint: String, value: String, type: Int) = EditText(this).apply {
        this.hint = hint
        setText(value)
        inputType = InputType.TYPE_CLASS_TEXT or type
        setSingleLine()
        content.addView(this)
    }

    private fun button(label: String, into: ViewGroup = content, onClick: () -> Unit) = Button(this).apply {
        text = label
        setOnClickListener { onClick() }
        into.addView(this)
    }

    private fun row(build: (LinearLayout) -> Unit) {
        val r = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        build(r)
        content.addView(r)
    }

    private fun check(title: String, ok: Boolean, action: String, onFix: () -> Unit) {
        text("${if (ok) "✅" else "❌"}  $title", size = 16f)
        if (!ok) button(action, onClick = onFix).apply { visibility = View.VISIBLE }
    }
}
