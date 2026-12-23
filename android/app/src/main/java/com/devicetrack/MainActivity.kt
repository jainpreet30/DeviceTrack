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
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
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
            setPadding(dp(16), dp(20), dp(16), dp(24))
        }
        val scroll = ScrollView(this).apply {
            setBackgroundColor(Ui.BG)
            addView(content)
            // Keep clear of the status / navigation bars on edge-to-edge phones.
            setOnApplyWindowInsetsListener { v, insets ->
                @Suppress("DEPRECATION")
                v.setPadding(0, insets.systemWindowInsetTop, 0, insets.systemWindowInsetBottom)
                insets
            }
        }
        window.statusBarColor = Ui.BG
        window.navigationBarColor = Ui.BG
        @Suppress("DEPRECATION")
        window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or
            (if (Build.VERSION.SDK_INT >= 27) View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR else 0)
        setContentView(scroll)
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

    /** The check-in card sits on top without pausing us: refresh when it goes away. */
    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus && prefs.enrolled) refresh()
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
        text("DeviceTrack", size = 13f, color = Ui.INK_MUTED, bold = true)
        text("Set up this phone", size = 24f, bold = true)
        val c = card()
        text("Ask whoever runs DeviceTrack for the server address and enrollment key.", size = 14f, color = Ui.INK_MUTED, into = c)
        val server = field(c, "Server URL", prefs.serverUrl, InputType.TYPE_TEXT_VARIATION_URI)
        val key = field(c, "Enrollment key", "", InputType.TYPE_TEXT_VARIATION_PASSWORD)
        val defaultName = "${Build.MANUFACTURER.replaceFirstChar { it.uppercase() }} ${Build.MODEL}".trim()
        val name = field(c, "Device name", defaultName, InputType.TYPE_TEXT_FLAG_CAP_WORDS)
        val status = text("", size = 13f, color = Ui.INK_MUTED, into = c)
        button("Enroll this phone", into = c, top = 8) {
            val url = server.text.toString().trim().let { if (it.startsWith("http")) it else "https://$it" }
            status.text = "Enrolling…"
            status.visibility = View.VISIBLE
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
        text("DeviceTrack", size = 13f, color = Ui.INK_MUTED, bold = true)
        text(s?.deviceName?.ifEmpty { null } ?: "This phone", size = 24f, bold = true)

        // --- who has it ---
        val c = card()
        val held = s?.holderId != null
        c.addView(TextView(this).apply {
            text = if (held) "IN USE" else "AVAILABLE"
            textSize = 11f
            typeface = Typeface.DEFAULT_BOLD
            letterSpacing = 0.08f
            val color = if (held) Ui.AMBER else Ui.GREEN
            setTextColor(color)
            background = Ui.shape(this@MainActivity, (color and 0x00FFFFFF) or 0x1F000000, radius = 99)
            setPadding(dp(10), dp(3), dp(10), dp(3))
        }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        text(if (held) "With ${s?.holderName}" else "Nobody has it", size = 20f, bold = true, into = c, top = 8)
        text(s?.officeName ?: "Office unknown", size = 14f, color = Ui.INK_MUTED, into = c)
        val actions = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        c.addView(actions, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(14) })
        button(if (held) "Switch user" else "Check out", into = actions, weight = 1f) { pickDeveloper() }
        if (held) button("Return", into = actions, filled = false, weight = 1f, left = 8) { returnDevice() }

        // --- setup ---
        val overlayOk = Settings.canDrawOverlays(this)
        val notifOk = Build.VERSION.SDK_INT < 33 ||
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        val batteryOk = getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)
        val setup = card()
        text("Setup", size = 15f, bold = true, into = setup)
        if (overlayOk && notifOk && batteryOk) {
            text("✓  All set — the check-in screen shows on unlock", size = 14f, color = Ui.GREEN, into = setup, top = 4)
        } else {
            text("Needed so the check-in screen keeps working.", size = 13f, color = Ui.INK_MUTED, into = setup)
        }
        if (!(overlayOk && notifOk && batteryOk)) check(setup, "Show over other apps", overlayOk) {
            startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName")))
        }
        if (Build.VERSION.SDK_INT >= 33 && !(overlayOk && notifOk && batteryOk)) check(setup, "Notifications", notifOk) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        }
        if (!(overlayOk && notifOk && batteryOk)) check(setup, "Run in background", batteryOk) {
            startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
        }
        val oem = Build.MANUFACTURER.lowercase()
        if (listOf("xiaomi", "redmi", "poco", "oppo", "realme", "vivo", "oneplus", "huawei", "honor", "samsung").any { oem.contains(it) }) {
            setupRow(setup, "Battery usage: Unrestricted", "Open") {
                startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
            }
        }

        // --- footer ---
        val foot = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; setPadding(dp(4), dp(12), dp(4), 0) }
        content.addView(foot)
        foot.addView(TextView(this).apply {
            text = prefs.serverUrl
            textSize = 12f
            setTextColor(Ui.INK_MUTED)
            setSingleLine()
            ellipsize = android.text.TextUtils.TruncateAt.MIDDLE
        }, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        foot.addView(Ui.link(this, "Unenroll", 0xFFDC2626.toInt()).apply { textSize = 13f }.also { it.setOnClickListener {
            AlertDialog.Builder(this)
                .setMessage("Remove this phone's DeviceTrack setup? You can enroll it again later.")
                .setPositiveButton("Unenroll") { _, _ ->
                    TrackerService.stop(this)
                    prefs.clear()
                    render()
                }
                .setNegativeButton("Cancel", null)
                .show()
        } })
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

    /** White rounded section. */
    private fun card(): LinearLayout = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        background = Ui.shape(this@MainActivity, Ui.WHITE, radius = 16, stroke = Ui.INK_LINE)
        setPadding(dp(16), dp(16), dp(16), dp(16))
        content.addView(this, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(14) })
    }

    private fun text(t: String, size: Float = 15f, bold: Boolean = false, color: Int = Ui.INK, into: ViewGroup = content, top: Int = 0) =
        TextView(this).apply {
            text = t
            textSize = size
            setTextColor(color)
            if (bold) typeface = Typeface.DEFAULT_BOLD
            setPadding(0, dp(top), 0, dp(2))
            if (t.isEmpty()) visibility = View.GONE
            into.addView(this)
        }

    private fun field(into: ViewGroup, hint: String, value: String, type: Int) = EditText(this).apply {
        this.hint = hint
        setText(value)
        textSize = 15f
        inputType = InputType.TYPE_CLASS_TEXT or type
        setSingleLine()
        setTextColor(Ui.INK)
        background = Ui.shape(this@MainActivity, Ui.BG, radius = 10, stroke = Ui.INK_LINE)
        minHeight = dp(46)
        setPadding(dp(12), dp(10), dp(12), dp(10))
        into.addView(this, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(10) })
    }

    private fun button(
        label: String, into: ViewGroup = content, filled: Boolean = true,
        weight: Float = 0f, left: Int = 0, top: Int = 0, onClick: () -> Unit,
    ) = Ui.button(this, label, filled = filled, dark = false).apply {
        setOnClickListener { onClick() }
        val w = if (weight > 0f) 0 else ViewGroup.LayoutParams.MATCH_PARENT
        into.addView(this, LinearLayout.LayoutParams(w, ViewGroup.LayoutParams.WRAP_CONTENT, weight).apply {
            leftMargin = dp(left); topMargin = dp(top)
        })
    }

    /** One line of the setup card: a label, then a small action on the right. */
    private fun setupRow(into: ViewGroup, title: String, action: String?, done: Boolean? = null, onClick: () -> Unit = {}) {
        val r = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; minimumHeight = dp(40) }
        into.addView(r, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(4) })
        r.addView(TextView(this).apply {
            text = when (done) { true -> "✓  $title"; false -> "•  $title"; null -> "•  $title" }
            textSize = 14f
            setTextColor(if (done == true) Ui.INK_MUTED else Ui.INK)
        }, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        if (action != null) r.addView(Ui.link(this, action).apply { textSize = 13f; setOnClickListener { onClick() } })
    }

    private fun check(into: ViewGroup, title: String, ok: Boolean, onFix: () -> Unit) =
        setupRow(into, title, if (ok) null else "Allow", done = ok, onClick = onFix)
}
