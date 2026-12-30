package com.devicetrack

import android.app.NotificationManager
import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.SharedPreferences
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.text.InputType
import android.text.format.DateFormat
import android.text.format.DateUtils
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import java.util.Date
import kotlin.concurrent.thread

/**
 * Setup + status screen. First run: enroll the phone with the server. After that: shows who has it,
 * lets you check in / return, and walks through the permissions the unlock screen needs.
 */
class MainActivity : Activity() {

    companion object {
        const val EXTRA_CHECK_IN = "checkIn"
        const val EXTRA_RETURN = "return"
        /** How long a change may take to reach the server before we call it offline. */
        private const val SENDING_MS = 3000L
    }

    private lateinit var prefs: Prefs
    private lateinit var api: Api
    private lateinit var content: LinearLayout
    private var returning: ReturnScreen? = null
    private lateinit var projects: ProjectDropdown
    private var projectField: View? = null
    /** The last try didn't reach the server, so what's shown is what the phone remembers. */
    private var unreachable = false
    private var refreshing = false
    private val checkIn by lazy {
        CheckInOverlay(
            this, activity = this,
            onPick = { u, office, project -> checkOutWith { api.checkout(u.id, office, project) } },
            onAddName = { name, office, project -> checkOutWith { api.checkoutNew(name, office, project) } },
        )
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = Prefs(this)
        api = Api(this, prefs)
        content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(16), dp(20), dp(16), dp(24))
        }
        val frame = FrameLayout(this).apply {
            setBackgroundColor(Ui.BG)
            addView(ScrollView(context).apply { addView(content) })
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
        window.decorView.systemUiVisibility = Ui.LIGHT_BARS
        projects = ProjectDropdown(frame, onPick = ::setProject, onToggle = ::render)
        setContentView(frame)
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
        if (hasFocus && prefs.enrolled) {
            render() // a check-out on the unlock screen is already saved: show it without waiting for the network
            refresh()
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
    }

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    private val renderLater = Runnable { render() }

    private fun render() {
        content.removeAllViews()
        projectField = null
        if (prefs.enrolled) renderStatus() else renderEnroll()
        projects.bind(prefs.state(), projectField)
    }

    // ---------- first-run enrollment ----------

    private fun renderEnroll() {
        text("DeviceTrack", size = 13f, color = Ui.INK_MUTED, bold = true)
        text("Set up this phone", size = 24f, bold = true)
        val c = card()
        text("Ask whoever runs DeviceTrack for the server address and enrollment key.", size = 14f, color = Ui.INK_MUTED, into = c)
        val server = field(c, "Server URL", prefs.serverUrl, InputType.TYPE_TEXT_VARIATION_URI, Limits.OTHER)
        val key = field(c, "Enrollment key", "", InputType.TYPE_TEXT_VARIATION_PASSWORD, Limits.OTHER)
        val defaultName = "${Build.MANUFACTURER.replaceFirstChar { it.uppercase() }} ${Build.MODEL}".trim()
        val name = field(c, "Device name", defaultName.take(Limits.DEVICE), InputType.TYPE_TEXT_FLAG_CAP_WORDS, Limits.DEVICE)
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
                    }.onFailure { status.text = if (it is ApiException) "Couldn't enroll: ${it.message}" else "Can't reach the server. Check the address and the Wi-Fi." }
                }
            }
        }
        // Removed on the dashboard: only then can the phone be let go of.
        if (Protection.isOwner(this)) content.addView(Ui.link(this, "Let this phone be uninstalled", Ui.INK_MUTED).apply {
            textSize = 13f
            setOnClickListener {
                AlertDialog.Builder(this@MainActivity)
                    .setMessage("DeviceTrack stops managing this phone and can be uninstalled. Protecting it again needs a USB cable.")
                    .setPositiveButton("Let go") { _, _ -> Protection.giveUp(this@MainActivity); render() }
                    .setNegativeButton("Cancel", null).show()
            }
        })
    }

    // ---------- status + permissions ----------

    private fun renderStatus() {
        val s = prefs.state()
        text("DeviceTrack", size = 13f, color = Ui.INK_MUTED, bold = true)
        text(s?.deviceName?.ifEmpty { null } ?: "This phone", size = 24f, bold = true)

        if (unreachable) offlineCard()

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
        c.addView(holderRow(s), LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(14) })
        if (held && s?.hasProjects == true) {
            // A dropdown field, like the name when checking in: a small label, then the project in bold.
            val r = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                background = Ui.shape(this@MainActivity, Ui.WHITE, stroke = if (projects.isOpen) Ui.ACCENT else Ui.INK_LINE)
                setPadding(dp(16), dp(8), dp(16), dp(8))
                contentDescription = "Project: ${s.project?.name ?: "none"}. Change"
                setOnClickListener { projects.toggle() }
            }
            c.addView(r, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(14) })
            val names = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
            r.addView(names, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply { rightMargin = dp(8) })
            text("Project", size = 12f, color = Ui.INK_MUTED, into = names)
            text(s.project?.name ?: "No project", size = 17f, bold = s.project != null, color = if (s.project != null) Ui.INK else Ui.INK_MUTED, into = names).apply {
                maxLines = 2
                ellipsize = android.text.TextUtils.TruncateAt.END
            }
            r.addView(TextView(this).apply {
                text = if (projects.isOpen) "▴" else "▾"
                textSize = 18f
                setTextColor(Ui.INK_MUTED)
            })
            projectField = r
        }
        val waiting = prefs.queue
        content.removeCallbacks(renderLater)
        // Normally it's sent within a moment: only mention it when it isn't.
        if (waiting.any { System.currentTimeMillis() - it.at < SENDING_MS }) content.postDelayed(renderLater, SENDING_MS)
        else if (waiting.isNotEmpty() && !unreachable) text("Saved on this phone, not sent yet", size = 13f, color = Ui.AMBER, into = c, top = 6)
        if (s?.locateId != null) text("An admin is tracking this phone's location", size = 13f, color = Ui.INK_MUTED, into = c, top = 6)
        val actions = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        c.addView(actions, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(14) })
        button(if (held) "Switch user" else "Check out", into = actions, weight = 1f) { pickDeveloper() }
        if (held) button("Return", into = actions, filled = false, weight = 1f, left = 8) { returnDevice() }

        // --- setup ---
        val overlayOk = Settings.canDrawOverlays(this)
        val notifOk = getSystemService(NotificationManager::class.java).areNotificationsEnabled()
        val batteryOk = getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)
        val lockOk = ScreenLock.allowed(this)
        val dataOff = MobileData.state(this).let { it == "off" || it == "airplane" }
        val locationOn = Locator.canMeasure(this)
        val locationOk = Locator.allowed(this)
        // Only what still needs doing. All done: no card. It's back by itself when something is switched off later.
        if (overlayOk && notifOk && batteryOk && lockOk && !dataOff && locationOn && locationOk) return footer()
        val setup = card()
        text("Finish setup", size = 15f, bold = true, into = setup)
        text("This goes away once everything is done.", size = 13f, color = Ui.INK_MUTED, into = setup)
        if (!overlayOk) todo(setup, "Show over other apps") {
            startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName")))
        }
        if (!notifOk) todo(setup, "Notifications") {
            startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName))
        }
        if (!lockOk) todo(setup, "Lock the phone when returned") { startActivity(ScreenLock.requestIntent(this)) }
        if (!batteryOk) todo(setup, "Battery usage: Unrestricted") {
            startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
        }
        if (dataOff) todo(setup, "Mobile data on, to find it away from Wi-Fi") {
            startActivity(MobileData.settings())
        }
        if (!locationOn) todo(setup, "Location switched on, to find a lost phone") {
            startActivity(Intent(Settings.ACTION_LOCATION_SOURCE_SETTINGS))
        }
        if (!locationOk) todo(setup, "Location all the time, to find a lost phone") {
            val fine = android.Manifest.permission.ACCESS_FINE_LOCATION
            val asked = getPreferences(MODE_PRIVATE)
            // Android stops showing its question after a "no", and "only while using the app" is changed in settings.
            if (checkSelfPermission(fine) == android.content.pm.PackageManager.PERMISSION_GRANTED ||
                (asked.getBoolean("location", false) && !shouldShowRequestPermissionRationale(fine))) {
                startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
            } else {
                asked.edit().putBoolean("location", true).apply()
                requestPermissions(arrayOf(fine, android.Manifest.permission.ACCESS_COARSE_LOCATION), 1)
            }
        }
        footer()
    }

    private fun footer() {
        val foot = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; setPadding(dp(4), dp(12), dp(4), 0) }
        content.addView(foot)
        foot.addView(TextView(this).apply {
            text = prefs.serverUrl
            textSize = 12f
            setTextColor(Ui.INK_MUTED)
            setSingleLine()
            ellipsize = android.text.TextUtils.TruncateAt.MIDDLE
        }, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
    }

    /** What's on the screen is what this phone last heard, plus what was done on it since. */
    private fun offlineCard() {
        val c = card()
        c.background = Ui.shape(this, 0xFFFFFBEB.toInt(), radius = 16, stroke = 0xFFFDE68A.toInt())
        text("Can't reach the server", size = 15f, bold = true, into = c)
        val since = prefs.confirmedAt
        val waiting = prefs.queue.size
        text(listOfNotNull(
            if (since > 0) "Showing what was saved ${if (DateUtils.isToday(since)) "at" else "on"} ${shortTime(since)}." else null,
            "You can still check out and return.",
            if (waiting > 0) "$waiting change${if (waiting == 1) " is" else "s are"} saved here and will be sent by itself." else null,
        ).joinToString(" "), size = 13f, color = Ui.INK_MUTED, into = c, top = 2)
        c.addView(Ui.link(this, if (refreshing) "Trying…" else "Try again").apply { setOnClickListener { refresh(); render() } })
    }

    private fun refresh() {
        if (refreshing) return
        refreshing = true
        thread {
            val r = runCatching { api.state() }
            runOnUiThread {
                refreshing = false
                val was = unreachable
                unreachable = r.exceptionOrNull() is java.io.IOException
                if (!prefs.enrolled) TrackerService.start(this, TrackerService.ACTION_REFRESH) // removed on the dashboard: it cleans up
                if (r.isSuccess || unreachable || was || !prefs.enrolled) render()
                if (r.isSuccess && checkIn.isShowing) checkIn.show(r.getOrNull()) // newest names
            }
        }
    }

    /** Ask which office the phone is being left in, then return it. */
    private fun returnDevice(fromNotification: Boolean = false) {
        val done = { if (fromNotification) finish() }
        if (returning?.isShowing == true) return
        val offices = prefs.state()?.offices.orEmpty()
        if (offices.isEmpty()) {
            act(onDone = done) { api.giveBack() }
            return
        }
        returning = ReturnScreen(
            this,
            onReturn = { office -> act(onDone = done) { api.giveBack(office) } },
            onCancel = done,
        ).also { it.show(prefs.state()!!) }
    }

    /** Check out / Switch user: the same screen as after unlock, opened inside the app. */
    private fun pickDeveloper() {
        checkIn.show(prefs.state())
        refresh()
    }

    /** The holder uses the phone for something else now. */
    private fun setProject(p: DtProject?) {
        api.setProject(p)
        render()
        TrackerService.start(this, TrackerService.ACTION_REFRESH)
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        @Suppress("DEPRECATION")
        if (projects.isOpen) projects.close() else super.onBackPressed()
    }

    private fun checkOutWith(call: () -> DtState) {
        thread {
            val r = runCatching(call)
            runOnUiThread {
                if (isDestroyed) return@runOnUiThread
                r.onSuccess {
                    checkIn.dismiss()
                    render()
                    WifiSwitch.checkedIn(this)
                    Toast.makeText(this, "Checked out to ${it.holderName ?: "you"}", Toast.LENGTH_SHORT).show()
                    TrackerService.start(this, TrackerService.ACTION_REFRESH)
                }.onFailure {
                    if (!prefs.enrolled) {
                        checkIn.dismiss()
                        render()
                    } else {
                        checkIn.showError(if (it is ApiException) it.message ?: "The server refused." else "No connection. Check the Wi-Fi and try again.")
                    }
                }
            }
        }
    }

    /** The service sent (or saved) something while this screen is open. */
    private val onQueueChange = SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
        if (key == Prefs.KEY_CONFIRMED && unreachable) { // the service got through
            unreachable = false
            render()
        } else if (key == Prefs.KEY_QUEUE) render()
    }

    override fun onStart() {
        super.onStart()
        prefs.listen(onQueueChange)
    }

    override fun onStop() {
        prefs.unlisten(onQueueChange)
        super.onStop()
    }

    override fun onDestroy() {
        checkIn.dismiss()
        returning?.dismiss()
        super.onDestroy()
    }

    /** Run a server call in the background, then redraw. */
    private fun act(onDone: () -> Unit = {}, block: () -> DtState) {
        thread {
            val r = runCatching(block)
            runOnUiThread {
                TrackerService.start(this, TrackerService.ACTION_REFRESH)
                r.onSuccess { s ->
                    returning?.dismiss()
                    render()
                    if (s.holderId == null) {
                        Toast.makeText(this, "Returned${s.officeName?.let { " · $it" } ?: ""}", Toast.LENGTH_SHORT).show()
                        ScreenLock.closeAndLock(this)
                    }
                    onDone()
                }.onFailure {
                    render()
                    if (returning?.isShowing == true && prefs.enrolled) {
                        returning?.showError("Couldn't return it: ${it.message}")
                        return@onFailure
                    }
                    returning?.dismiss()
                    AlertDialog.Builder(this).setMessage("Didn't work: ${it.message}").setPositiveButton("OK", null).show()
                }
            }
        }
    }

    /** Who has it, at a glance: a big initials circle, the name, then the office and since when. */
    private fun holderRow(s: DtState?): LinearLayout {
        val name = s?.holderName
        val letters = name?.split(" ")?.mapNotNull { word -> word.firstOrNull { it.isLetterOrDigit() } }.orEmpty() // skips emoji
        val initials = when {
            name == null -> "✓"
            letters.isEmpty() -> "?"
            else -> listOf(letters.first(), letters.last()).take(letters.size).joinToString("").uppercase()
        }
        val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        row.addView(TextView(this).apply {
            text = initials
            textSize = 24f
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            setTextColor(Ui.WHITE)
            background = Ui.shape(this@MainActivity, if (name != null) Ui.ACCENT else Ui.GREEN, radius = 99)
        }, LinearLayout.LayoutParams(dp(60), dp(60)))
        val texts = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        row.addView(texts, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply { leftMargin = dp(14) })
        text(name ?: "Free to use", size = 26f, bold = true, into = texts).apply {
            maxLines = 2
            ellipsize = android.text.TextUtils.TruncateAt.END
        }
        text(listOfNotNull(s?.officeName ?: "Office unknown", s?.holderSince?.let { "since ${shortTime(it)}" }).joinToString("  ·  "),
            size = 15f, color = Ui.INK_MUTED, into = texts)
        return row
    }

    /** "4:39 PM" today, "22 Dec" before that. */
    private fun shortTime(at: Long): String =
        if (DateUtils.isToday(at)) DateFormat.getTimeFormat(this).format(Date(at))
        else DateUtils.formatDateTime(this, at, DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_ABBREV_MONTH or DateUtils.FORMAT_NO_YEAR)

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

    private fun field(into: ViewGroup, hint: String, value: String, type: Int, max: Int) = EditText(this).apply {
        this.hint = hint
        filters = arrayOf(android.text.InputFilter.LengthFilter(max))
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
    ) = Ui.button(this, label, filled = filled).apply {
        setOnClickListener { onClick() }
        val w = if (weight > 0f) 0 else ViewGroup.LayoutParams.MATCH_PARENT
        into.addView(this, LinearLayout.LayoutParams(w, ViewGroup.LayoutParams.WRAP_CONTENT, weight).apply {
            leftMargin = dp(left); topMargin = dp(top)
        })
    }

    /** One line of the setup card: what's missing, then "Allow" on the right. */
    private fun todo(into: ViewGroup, title: String, onFix: () -> Unit) {
        val r = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; minimumHeight = dp(40) }
        into.addView(r, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(4) })
        r.addView(TextView(this).apply {
            text = "•  $title"
            textSize = 14f
            setTextColor(Ui.INK)
        }, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        r.addView(Ui.link(this, "Allow").apply { textSize = 13f; setOnClickListener { onFix() } })
    }
}
