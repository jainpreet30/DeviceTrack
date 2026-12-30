package com.devicetrack

import android.app.Activity
import android.app.Dialog
import android.content.Context
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.os.Build
import android.text.InputType
import android.text.TextUtils
import android.view.ContextThemeWrapper
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

/**
 * Full-screen "Who's using this phone?": pick your name from a searchable dropdown, or, if it isn't
 * there, create it. Then the office, and if you like a project: the ones from your last check-in are
 * already selected.
 *
 * Used in two places:
 *  - by the service, drawn over every app right after unlock. It stays until someone checks in, unless
 *    the phone already has a holder (Switch user), who can go back. Needs "Display over other apps".
 *  - by the app's Check out / Switch user button ([activity] set), where Back closes it.
 */
class CheckInOverlay(
    context: Context,
    private val activity: Activity? = null,
    private val onPick: (DtUser, String?, DtProject?) -> Unit,
    private val onAddName: (String, String?, DtProject?) -> Unit,
) {
    private val ctx = ContextThemeWrapper(context, android.R.style.Theme_Material_Light_NoActionBar)
    private val wm = context.getSystemService(WindowManager::class.java)
    private var root: FrameLayout? = null
    private var dialog: Dialog? = null

    private lateinit var page: LinearLayout
    private lateinit var subtitle: TextView
    private lateinit var dropdown: LinearLayout
    private lateinit var dropdownText: TextView
    private lateinit var dropdownArrow: TextView
    private lateinit var officeBox: LinearLayout
    private lateinit var officeRow: LinearLayout
    private lateinit var back: TextView
    private lateinit var projectLabel: TextView
    private lateinit var projectField: LinearLayout
    private lateinit var projectText: TextView
    private lateinit var projectArrow: TextView
    private lateinit var checkOutBtn: TextView
    private lateinit var message: TextView
    private lateinit var panel: LinearLayout
    private lateinit var search: EditText
    private lateinit var options: LinearLayout

    private var users: List<DtUser> = emptyList()
    private var holderName: String? = null
    private var selected: DtUser? = null
    /** A name that isn't on the server yet; added when they check out. */
    private var newName: String? = null
    private var offices: List<DtOffice> = emptyList()
    private var office: String? = null
    private var busy = false
    /** They opened the list or picked an office: stop suggesting a name. */
    private var touched = false
    private var imeHeight = 0
    /** Null: the server doesn't know projects. */
    private var projects: List<DtProject>? = null
    private var canAddProjects = false
    private var project: DtProject? = null
    /** They picked one (or none) themselves: keep it when the name changes. */
    private var projectTouched = false
    /** The list that's open is the projects, not the names. */
    private var forProject = false
    private var held = false

    val isShowing: Boolean get() = root != null
    private val isOpen: Boolean get() = panel.visibility == View.VISIBLE
    /** Going back changes nothing, so it's only for a phone someone already has. In the app there's a screen to go back to. */
    val canLeave: Boolean get() = activity != null || held

    private fun dp(v: Int) = Ui.dp(ctx, v)

    fun show(state: DtState?) {
        if (root == null) {
            busy = false
            touched = false
            selected = null
            newName = null
            office = null
            project = null
            projectTouched = false
            forProject = false
            imeHeight = 0
            val view = build()
            if (activity != null) showDialog(activity, view) else showOverlay(view)
            root = view
        }
        bind(state)
    }

    private fun showOverlay(view: View) {
        val params = WindowManager.LayoutParams(
            WindowManager.LayoutParams.MATCH_PARENT,
            WindowManager.LayoutParams.MATCH_PARENT,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE
        }
        wm.addView(view, params)
    }

    private fun showDialog(activity: Activity, view: View) {
        dialog = Dialog(activity, android.R.style.Theme_Material_Light_NoActionBar).apply {
            setContentView(view)
            window?.apply {
                setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
                setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
                statusBarColor = Ui.BG
                navigationBarColor = Ui.BG
                @Suppress("DEPRECATION")
                decorView.systemUiVisibility = Ui.LIGHT_BARS
            }
            setOnDismissListener { root = null; dialog = null }
            show()
        }
    }

    fun dismiss() {
        val view = root ?: return
        hideKeyboard()
        val d = dialog
        if (d != null) runCatching { d.dismiss() } else runCatching { wm.removeView(view) }
        root = null
        dialog = null
    }

    /** The server refused (or we're offline): keep the screen up and say why. */
    fun showError(text: String) {
        if (root == null) return
        busy = false
        setMessage(text, error = true)
        refreshButton()
    }

    // ---------- state ----------

    private fun bind(state: DtState?) {
        // The person who already has the phone isn't offered again ("Switch user").
        val holderId = state?.holderId
        holderName = state?.holderName
        held = holderId != null
        back.visibility = if (canLeave) View.VISIBLE else View.GONE
        if (state != null) {
            projects = state.projects.takeIf { state.hasProjects }?.sortedBy { it.name.lowercase() }
            canAddProjects = state.canAddProjects
        }
        // Archived in the meantime: back to none. One they're just creating isn't in the list yet.
        project = project?.let { p -> projects?.find { it.id == p.id || it.name.equals(p.name, ignoreCase = true) } ?: p.takeIf { it == Api.newProject(it.name) && canAddProjects } }
        users = (state?.users ?: users).filter { it.id != holderId }.sortedBy { it.name.lowercase() }
        selected = selected?.let { s -> users.find { it.id == s.id } }
        offices = state?.offices ?: offices
        if (offices.none { it.id == office }) office = null
        // Nobody has it: suggest whoever returned it last, with their office. Often they're just picking it up again.
        if (state != null && holderId == null && !touched && !busy) {
            selected = users.find { it.id == state.lastHolderId }
            office = selected?.office?.takeIf { id -> offices.any { it.id == id } }
            if (!projectTouched) project = projects?.find { it.id == selected?.project }
        }
        renderOffices()
        val parts = listOfNotNull(
            state?.holderName?.let { "Now with $it" },
            state?.deviceName?.takeIf { it.isNotEmpty() },
            state?.officeName,
        )
        subtitle.text = if (state == null) "Offline · last known list" else parts.joinToString("  ·  ")
        subtitle.visibility = if (subtitle.text.isEmpty()) View.GONE else View.VISIBLE
        renderOptions()
        renderField()
        if (users.isEmpty() && !busy) setMessage("Couldn't load names. Check Wi-Fi, or open the list and type your name.")
        refreshButton()
    }

    private fun setOpen(open: Boolean, projectList: Boolean = false) {
        if (busy) return
        if (open) {
            if (isOpen) search.setText("") // from the other list
            touched = true
            forProject = projectList
            search.hint = if (!projectList) "Search or type a new name" else if (canAddProjects) "Search or type a new project" else "Search projects"
            search.filters = arrayOf(android.text.InputFilter.LengthFilter(if (projectList) Limits.PROJECT else Limits.PERSON))
        }
        panel.visibility = if (open) View.VISIBLE else View.GONE
        if (open) {
            setMessage("")
            renderOptions()
        } else {
            hideKeyboard()
            search.setText("")
            search.clearFocus()
        }
        renderField()
    }

    private fun refreshButton() {
        val officeOk = offices.isEmpty() || office != null
        Ui.setEnabled(checkOutBtn, !busy && (selected != null || newName != null) && officeOk)
        checkOutBtn.text = when {
            activity != null -> if (busy) "Checking out…" else "Check out"
            else -> if (busy) "Checking in…" else "Check in" // after unlock
        }
    }

    private fun setMessage(text: String, error: Boolean = false) {
        message.text = text
        message.setTextColor(if (error) Ui.ERROR else Ui.INK_MUTED)
        message.visibility = if (text.isEmpty()) View.GONE else View.VISIBLE
    }

    private fun hideKeyboard() {
        if (::search.isInitialized) ctx.getSystemService(InputMethodManager::class.java).hideSoftInputFromWindow(search.windowToken, 0)
    }

    // ---------- actions ----------

    private fun leave() {
        if (canLeave && !busy) dismiss()
    }

    private fun query() = search.text.toString().trim().replace(Regex("\\s+"), " ")

    private fun matches(q: String) = if (q.isEmpty()) users else users.filter { it.name.contains(q, ignoreCase = true) }

    private fun matchingProjects(q: String) = projects.orEmpty().filter { it.name.contains(q, ignoreCase = true) }

    private fun canCreate(q: String) =
        q.length >= 2 && Limits.validName(q) && users.none { it.name.equals(q, ignoreCase = true) } && !q.equals(holderName, ignoreCase = true)

    private fun select(u: DtUser) {
        nameChosen(remembered = u.office, lastProject = u.project) { selected = u; newName = null }
    }

    /** With offices to choose from, a new person picks theirs before checking out. */
    private fun create(name: String) {
        if (offices.isEmpty()) return createAndCheckOut(name)
        nameChosen(remembered = null, lastProject = null) { selected = null; newName = name }
    }

    /** Preselects their last office and project, unless they picked those before choosing a name. */
    private fun nameChosen(remembered: String?, lastProject: String?, apply: () -> Unit) {
        val first = selected == null && newName == null
        apply()
        if (!first || office == null) office = remembered?.takeIf { id -> offices.any { it.id == id } }
        if (!projectTouched) project = projects?.find { it.id == lastProject }
        setOpen(false)
        renderOffices()
        setMessage(if (offices.isNotEmpty() && office == null) "Now pick your office." else "")
        refreshButton()
    }

    private fun pickProject(p: DtProject?) {
        project = p
        projectTouched = true
        setOpen(false)
    }

    private fun canCreateProject(q: String) = canAddProjects && q.isNotEmpty() && projects.orEmpty().none { it.name.equals(q, ignoreCase = true) }

    private fun pickOffice(id: String) {
        if (busy) return
        touched = true
        office = id
        setMessage("")
        renderOffices()
        refreshButton()
    }

    private fun confirmPick() {
        if (busy) return
        newName?.let { return createAndCheckOut(it) }
        val u = selected ?: return
        setOpen(false)
        busy = true
        refreshButton()
        onPick(u, office, project)
    }

    private fun createAndCheckOut(name: String) {
        if (busy) return
        setOpen(false)
        busy = true
        setMessage("Adding $name…")
        refreshButton()
        onAddName(name, office, project)
    }

    /** ✓ on the keyboard: pick the only match, or create the name when nobody matches. */
    private fun submitSearch() {
        val q = query()
        if (forProject) {
            val found = matchingProjects(q)
            when {
                q.isNotEmpty() && found.size == 1 -> pickProject(found[0])
                found.isEmpty() && canCreateProject(q) -> pickProject(Api.newProject(q))
                else -> hideKeyboard()
            }
            return
        }
        val found = matches(q)
        when {
            q.isEmpty() -> hideKeyboard()
            found.size == 1 -> select(found[0])
            found.isEmpty() && canCreate(q) -> create(q)
            else -> hideKeyboard()
        }
    }

    // ---------- views ----------

    private fun label(t: String, size: Float, color: Int, bold: Boolean = false) = TextView(ctx).apply {
        text = t
        textSize = size
        setTextColor(color)
        if (bold) typeface = Typeface.DEFAULT_BOLD
    }

    private fun lp(w: Int = ViewGroup.LayoutParams.MATCH_PARENT, top: Int = 0, weight: Float = 0f) =
        LinearLayout.LayoutParams(w, ViewGroup.LayoutParams.WRAP_CONTENT, weight).apply { topMargin = top }

    private fun renderField() {
        val name = selected?.name ?: newName?.let { "$it  (new)" }
        dropdownText.text = name ?: "Select your name"
        dropdownText.setTextColor(if (name != null) Ui.INK else Ui.INK_MUTED)
        val namesOpen = isOpen && !forProject
        dropdownArrow.text = if (namesOpen) "▴" else "▾"
        dropdown.background = Ui.shape(ctx, Ui.WHITE, stroke = if (namesOpen) Ui.ACCENT else Ui.INK_LINE)

        val show = if (projects == null) View.GONE else View.VISIBLE
        projectLabel.visibility = show
        projectField.visibility = show
        val p = project
        projectText.text = if (p == null) "No project" else if (projects.orEmpty().any { it.id == p.id }) p.name else "${p.name}  (new)"
        projectText.setTextColor(if (p != null) Ui.INK else Ui.INK_MUTED)
        projectArrow.text = if (isOpen && forProject) "▴" else "▾"
        projectField.background = Ui.shape(ctx, Ui.WHITE, stroke = if (isOpen && forProject) Ui.ACCENT else Ui.INK_LINE)
    }

    private fun renderOffices() {
        officeBox.visibility = if (offices.isEmpty()) View.GONE else View.VISIBLE
        Ui.officeButtons(officeRow, offices, office, ::pickOffice)
    }

    private fun row(text: String, color: Int, bold: Boolean = false, onClick: (() -> Unit)? = null) {
        val v = label(text, 16f, color, bold).apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(16), 0, dp(16), 0)
            setSingleLine()
            ellipsize = TextUtils.TruncateAt.MIDDLE
            if (onClick != null) setOnClickListener { onClick() }
        }
        options.addView(v, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(ROW_H)))
    }

    private fun renderOptions() {
        options.removeAllViews()
        val q = query()
        if (forProject) {
            val found = matchingProjects(q)
            if (q.isEmpty()) row(if (project == null) "✓  No project" else "No project", if (project == null) Ui.ACCENT else Ui.INK, project == null) { pickProject(null) }
            for (p in found) {
                val isSel = p.id == project?.id
                row(if (isSel) "✓  ${p.name}" else p.name, if (isSel) Ui.ACCENT else Ui.INK, isSel) { pickProject(p) }
            }
            if (canCreateProject(q)) row("+  Create “$q”", Ui.ACCENT, bold = true) { pickProject(Api.newProject(q)) }
            else if (found.isEmpty() && q.isNotEmpty()) row("No project with that name", Ui.INK_MUTED)
            if (canAddProjects && search.length() >= Limits.PROJECT) row("Project names can be up to ${Limits.PROJECT} characters", Ui.INK_MUTED)
            fitPanel()
            return
        }
        val found = matches(q)
        for (u in found) {
            val isSel = u.id == selected?.id
            row(if (isSel) "✓  ${u.name}" else u.name, if (isSel) Ui.ACCENT else Ui.INK, isSel) { select(u) }
        }
        when {
            canCreate(q) -> row(if (offices.isEmpty()) "+  Create “$q” and check out" else "+  Create “$q”", Ui.ACCENT, bold = true) { create(q) }
            q.isNotEmpty() && q.equals(holderName, ignoreCase = true) -> row("$holderName already has this phone", Ui.INK_MUTED)
            found.isEmpty() && q.length >= 2 && !Limits.validName(q) -> row("Use letters only, no emoji or symbols", Ui.INK_MUTED)
            found.isEmpty() -> row(if (q.isEmpty()) "Type your name to add it" else "Keep typing your full name", Ui.INK_MUTED)
        }
        if (search.length() >= Limits.PERSON) row("Names can be up to ${Limits.PERSON} characters", Ui.INK_MUTED)
        fitPanel()
    }

    /**
     * The dropdown floats under its field. It's as tall as its rows, but always ends above the keyboard; if that leaves
     * too little room it moves up over the page, which stays where it is.
     */
    private fun fitPanel() {
        val r = root ?: return
        val field = if (forProject) projectField else dropdown
        if (r.height == 0 || field.height == 0) return
        val want = dp(SEARCH_H + 1 + options.childCount * ROW_H + 8)
        val end = r.height - imeHeight - dp(12)
        val atLeast = minOf(want, dp(SEARCH_H + 1 + 3 * ROW_H + 8))
        val top = minOf(field.bottom + dp(8), end - atLeast).coerceAtLeast(page.paddingTop) // the page starts at the top of the root
        val height = minOf(want, end - top).coerceAtLeast(dp(SEARCH_H + ROW_H))
        val lp = panel.layoutParams as FrameLayout.LayoutParams
        if (lp.topMargin != top || lp.height != height) {
            lp.topMargin = top
            lp.height = height
            panel.layoutParams = lp
        }
    }

    private fun build(): FrameLayout {
        val inApp = activity != null
        val small = ctx.resources.configuration.screenHeightDp < 680
        val frame = object : FrameLayout(ctx) {
            // Back closes the dropdown first. After that it does the same as "← Back", if that's there.
            override fun dispatchKeyEvent(event: KeyEvent): Boolean {
                if (event.keyCode != KeyEvent.KEYCODE_BACK) return super.dispatchKeyEvent(event)
                if (event.action == KeyEvent.ACTION_UP) {
                    if (isOpen) setOpen(false) else leave()
                }
                return true
            }
        }.apply {
            setBackgroundColor(Ui.BG)
            isFocusableInTouchMode = true
            @Suppress("DEPRECATION")
            if (!inApp) systemUiVisibility = Ui.LIGHT_BARS
        }

        page = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(24), dp(24), dp(24), dp(16))
            setOnClickListener { if (isOpen) setOpen(false) } // tapping outside the list closes it
        }
        frame.addView(page, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))

        // --- header ---
        back = Ui.link(ctx, "←  Back", Ui.INK).apply {
            textSize = 16f
            minHeight = dp(44)
            minWidth = dp(72)
            gravity = Gravity.CENTER_VERTICAL
            contentDescription = "Back"
            setOnClickListener { leave() }
        }
        page.addView(back, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { bottomMargin = dp(4) })
        page.addView(label(if (small) "Who's using this phone?" else "Who's using\nthis phone?", if (small) 23f else 30f, Ui.INK, bold = true).apply { setLineSpacing(0f, 1.05f) })
        subtitle = label("", 14f, Ui.INK_MUTED).apply { setPadding(0, dp(10), 0, 0); maxLines = 2; ellipsize = TextUtils.TruncateAt.END }
        page.addView(subtitle)

        // --- the field ---
        page.addView(label("YOUR NAME", 11f, Ui.INK_MUTED, bold = true).apply {
            letterSpacing = 0.08f
            setPadding(dp(2), dp(if (small) 18 else 28), 0, dp(8))
        })
        dropdownText = label("", 17f, Ui.INK).apply { setSingleLine(); ellipsize = TextUtils.TruncateAt.END }
        dropdownArrow = label("▾", 18f, Ui.INK_MUTED)
        dropdown = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(16), 0, dp(16), 0)
            addView(dropdownText, lp(0, weight = 1f))
            addView(dropdownArrow)
            setOnClickListener { if (isOpen && !forProject) setOpen(false) else setOpen(true) }
        }
        page.addView(dropdown, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(56)))

        // --- which office ---
        officeBox = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        officeBox.addView(label("OFFICE", 11f, Ui.INK_MUTED, bold = true).apply {
            letterSpacing = 0.08f
            setPadding(dp(2), dp(20), 0, dp(8))
        })
        officeRow = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL }
        officeBox.addView(officeRow, lp())
        page.addView(officeBox, lp())

        // --- what for ---
        projectLabel = label("PROJECT  (OPTIONAL)", 11f, Ui.INK_MUTED, bold = true).apply {
            letterSpacing = 0.08f
            setPadding(dp(2), dp(20), 0, dp(8))
        }
        page.addView(projectLabel)
        projectText = label("", 17f, Ui.INK).apply { setSingleLine(); ellipsize = TextUtils.TruncateAt.END }
        projectArrow = label("▾", 18f, Ui.INK_MUTED)
        projectField = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(16), 0, dp(16), 0)
            addView(projectText, lp(0, weight = 1f))
            addView(projectArrow)
            setOnClickListener { if (isOpen && forProject) setOpen(false) else setOpen(true, projectList = true) }
        }
        page.addView(projectField, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(52)))
        message = label("", 14f, Ui.INK_MUTED).apply { setPadding(dp(2), dp(12), dp(2), 0); visibility = View.GONE }
        page.addView(message)
        page.addView(View(ctx), LinearLayout.LayoutParams(0, 0, 1f))

        // --- bottom: the main button ---
        checkOutBtn = Ui.button(ctx, if (inApp) "Check out" else "Check in").apply { textSize = 16f; setOnClickListener { confirmPick() } }
        page.addView(checkOutBtn, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(54)).apply { topMargin = dp(12); bottomMargin = dp(8) })

        // --- the dropdown: search box, then the names. Drawn over the page, so nothing moves. ---
        panel = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            background = Ui.shape(ctx, Ui.WHITE, stroke = Ui.INK_LINE)
            elevation = dp(12).toFloat()
            visibility = View.GONE
            isClickable = true
        }
        val searchRow = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(16), 0, dp(12), 0)
        }
        searchRow.addView(label("🔍", 15f, Ui.INK_MUTED))
        search = EditText(ctx).apply {
            hint = "Search or type a new name"
            textSize = 16f
            setSingleLine()
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_WORDS or InputType.TYPE_TEXT_VARIATION_PERSON_NAME
            imeOptions = EditorInfo.IME_ACTION_DONE or EditorInfo.IME_FLAG_NO_EXTRACT_UI
            filters = arrayOf(android.text.InputFilter.LengthFilter(Limits.PERSON))
            setTextColor(Ui.INK)
            setHintTextColor(Ui.INK_MUTED)
            background = null
            setPadding(dp(10), 0, 0, 0)
            addTextChangedListener(object : android.text.TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
                override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
                override fun afterTextChanged(s: android.text.Editable?) = renderOptions()
            })
            setOnEditorActionListener { _, id, _ -> if (id == EditorInfo.IME_ACTION_DONE) { submitSearch(); true } else false }
        }
        searchRow.addView(search, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 1f))
        panel.addView(searchRow, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(SEARCH_H)))
        panel.addView(View(ctx).apply { setBackgroundColor(Ui.INK_LINE) }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(1)))
        options = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setPadding(0, dp(4), 0, dp(4)) }
        panel.addView(ScrollView(ctx).apply { addView(options) }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        frame.addView(panel, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(200)).apply {
            leftMargin = dp(24)
            rightMargin = dp(24)
        })

        // The keyboard only shortens the dropdown; the page behind keeps its full height and doesn't jump.
        var fullWidth = 0
        var fullHeight = 0
        frame.addOnLayoutChangeListener { v, _, _, _, _, _, _, _, _ ->
            if (v.width != fullWidth) { // first layout, or rotated
                fullWidth = v.width
                fullHeight = 0
            }
            if (v.height > fullHeight) {
                fullHeight = v.height
                v.post { page.layoutParams = page.layoutParams.apply { height = fullHeight } }
            }
            v.post { fitPanel() }
        }
        frame.setOnApplyWindowInsetsListener { v, insets ->
            if (Build.VERSION.SDK_INT >= 30) {
                val bars = insets.getInsets(WindowInsets.Type.systemBars())
                imeHeight = insets.getInsets(WindowInsets.Type.ime()).bottom
                page.setPadding(dp(24), bars.top + dp(24), dp(24), bars.bottom + dp(16))
                v.post { fitPanel() }
            }
            insets
        }
        return frame
    }

    private companion object {
        const val SEARCH_H = 52
        const val ROW_H = 48
    }
}
