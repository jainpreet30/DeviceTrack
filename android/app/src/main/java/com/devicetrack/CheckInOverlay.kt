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
 * there, create it and check out in one tap.
 *
 * Used in two places:
 *  - by the service, drawn over every app right after unlock. It stays until someone checks out or
 *    picks "Quick look". Needs the "Display over other apps" permission.
 *  - by the app's Check out / Switch user button ([activity] set), where Back or Cancel closes it.
 */
class CheckInOverlay(
    context: Context,
    private val activity: Activity? = null,
    private val onPick: (DtUser) -> Unit,
    private val onAddName: (String) -> Unit,
    private val onSnooze: () -> Unit = {},
) {
    private val ctx = ContextThemeWrapper(context, android.R.style.Theme_Material_NoActionBar)
    private val wm = context.getSystemService(WindowManager::class.java)
    private var root: FrameLayout? = null
    private var dialog: Dialog? = null

    private lateinit var page: LinearLayout
    private lateinit var subtitle: TextView
    private lateinit var dropdown: LinearLayout
    private lateinit var dropdownText: TextView
    private lateinit var dropdownArrow: TextView
    private lateinit var checkOutBtn: TextView
    private lateinit var message: TextView
    private lateinit var panel: LinearLayout
    private lateinit var search: EditText
    private lateinit var options: LinearLayout

    private var users: List<DtUser> = emptyList()
    private var holderName: String? = null
    private var selected: DtUser? = null
    private var busy = false
    private var imeHeight = 0

    val isShowing: Boolean get() = root != null
    private val isOpen: Boolean get() = panel.visibility == View.VISIBLE

    private fun dp(v: Int) = Ui.dp(ctx, v)

    fun show(state: DtState?) {
        if (root == null) {
            busy = false
            selected = null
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
        dialog = Dialog(activity, android.R.style.Theme_Material_NoActionBar).apply {
            setContentView(view)
            window?.apply {
                setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
                setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
                statusBarColor = Ui.CARD
                navigationBarColor = Ui.CARD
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
        users = (state?.users ?: users).filter { it.id != holderId }.sortedBy { it.name.lowercase() }
        selected = selected?.let { s -> users.find { it.id == s.id } }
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

    private fun setOpen(open: Boolean) {
        if (busy) return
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
        Ui.setEnabled(checkOutBtn, !busy && selected != null)
        checkOutBtn.text = if (busy) "Checking out…" else "Check out"
    }

    private fun setMessage(text: String, error: Boolean = false) {
        message.text = text
        message.setTextColor(if (error) Ui.ERROR else Ui.MUTED)
        message.visibility = if (text.isEmpty()) View.GONE else View.VISIBLE
    }

    private fun hideKeyboard() {
        if (::search.isInitialized) ctx.getSystemService(InputMethodManager::class.java).hideSoftInputFromWindow(search.windowToken, 0)
    }

    // ---------- actions ----------

    private fun query() = search.text.toString().trim().replace(Regex("\\s+"), " ")

    private fun matches(q: String) = if (q.isEmpty()) users else users.filter { it.name.contains(q, ignoreCase = true) }

    private fun canCreate(q: String) =
        q.length >= 2 && users.none { it.name.equals(q, ignoreCase = true) } && !q.equals(holderName, ignoreCase = true)

    private fun select(u: DtUser) {
        selected = u
        setOpen(false)
        setMessage("")
        refreshButton()
    }

    private fun confirmPick() {
        val u = selected ?: return
        if (busy) return
        setOpen(false)
        busy = true
        refreshButton()
        onPick(u)
    }

    private fun createAndCheckOut(name: String) {
        if (busy) return
        selected = null
        setOpen(false)
        busy = true
        setMessage("Adding $name…")
        refreshButton()
        onAddName(name)
    }

    /** ✓ on the keyboard: pick the only match, or create the name when nobody matches. */
    private fun submitSearch() {
        val q = query()
        val found = matches(q)
        when {
            q.isEmpty() -> hideKeyboard()
            found.size == 1 -> select(found[0])
            found.isEmpty() && canCreate(q) -> createAndCheckOut(q)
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
        dropdownText.text = selected?.name ?: "Select your name"
        dropdownText.setTextColor(if (selected != null) Ui.TEXT else Ui.MUTED)
        dropdownArrow.text = if (isOpen) "▴" else "▾"
        dropdown.background = Ui.shape(ctx, Ui.SURFACE, stroke = if (isOpen) Ui.ACCENT else Ui.LINE)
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
        val found = matches(q)
        for (u in found) {
            val isSel = u.id == selected?.id
            row(if (isSel) "✓  ${u.name}" else u.name, if (isSel) Ui.ACCENT else Ui.TEXT, isSel) { select(u) }
        }
        when {
            canCreate(q) -> row("+  Create “$q” and check out", Ui.ACCENT, bold = true) { createAndCheckOut(q) }
            q.isNotEmpty() && q.equals(holderName, ignoreCase = true) -> row("$holderName already has this phone", Ui.MUTED)
            found.isEmpty() -> row(if (q.isEmpty()) "Type your name to add it" else "Keep typing your full name", Ui.MUTED)
        }
        fitPanel()
    }

    /** The dropdown floats under the field. It's as tall as its rows, but always ends above the keyboard. */
    private fun fitPanel() {
        val r = root ?: return
        if (r.height == 0 || dropdown.height == 0) return
        val top = dropdown.bottom + dp(8) // the page starts at the top of the root
        val want = dp(SEARCH_H + 1 + options.childCount * ROW_H + 8)
        val room = r.height - imeHeight - top - dp(12)
        val height = minOf(want, room).coerceAtLeast(dp(SEARCH_H + ROW_H))
        val lp = panel.layoutParams as FrameLayout.LayoutParams
        if (lp.topMargin != top || lp.height != height) {
            lp.topMargin = top
            lp.height = height
            panel.layoutParams = lp
        }
    }

    private fun build(): FrameLayout {
        val inApp = activity != null
        val frame = object : FrameLayout(ctx) {
            // Back closes the dropdown first. After that it leaves the in-app screen, but not the unlock screen.
            override fun dispatchKeyEvent(event: KeyEvent): Boolean {
                if (event.keyCode != KeyEvent.KEYCODE_BACK) return super.dispatchKeyEvent(event)
                if (event.action == KeyEvent.ACTION_UP) {
                    if (isOpen) setOpen(false) else if (inApp && !busy) dismiss()
                }
                return true
            }
        }.apply {
            setBackgroundColor(Ui.CARD)
            isFocusableInTouchMode = true
        }

        page = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(24), dp(24), dp(24), dp(16))
            setOnClickListener { if (isOpen) setOpen(false) } // tapping outside the list closes it
        }
        frame.addView(page, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))

        // --- header ---
        page.addView(label("Who's using\nthis phone?", 30f, Ui.TEXT, bold = true).apply { setLineSpacing(0f, 1.05f) })
        subtitle = label("", 14f, Ui.MUTED).apply { setPadding(0, dp(10), 0, 0) }
        page.addView(subtitle)

        // --- the field ---
        page.addView(label("YOUR NAME", 11f, Ui.MUTED, bold = true).apply {
            letterSpacing = 0.08f
            setPadding(dp(2), dp(28), 0, dp(8))
        })
        dropdownText = label("", 17f, Ui.TEXT).apply { setSingleLine(); ellipsize = TextUtils.TruncateAt.END }
        dropdownArrow = label("▾", 18f, Ui.MUTED)
        dropdown = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(16), 0, dp(16), 0)
            addView(dropdownText, lp(0, weight = 1f))
            addView(dropdownArrow)
            setOnClickListener { setOpen(!isOpen) }
        }
        page.addView(dropdown, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(56)))
        message = label("", 14f, Ui.MUTED).apply { setPadding(dp(2), dp(12), dp(2), 0); visibility = View.GONE }
        page.addView(message)
        page.addView(View(ctx), LinearLayout.LayoutParams(0, 0, 1f))

        // --- bottom: the main button, then a small link ---
        checkOutBtn = Ui.button(ctx, "Check out").apply { textSize = 16f; setOnClickListener { confirmPick() } }
        page.addView(checkOutBtn, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(54)))
        val footer = LinearLayout(ctx).apply { gravity = Gravity.CENTER }
        page.addView(footer, lp(top = dp(6)))
        footer.addView(Ui.link(ctx, if (inApp) "Cancel" else "Quick look · 5 min", Ui.MUTED).apply {
            setOnClickListener { if (!busy) { if (inApp) dismiss() else onSnooze() } }
        })

        // --- the dropdown: search box, then the names. Drawn over the page, so nothing moves. ---
        panel = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            background = Ui.shape(ctx, Ui.SURFACE, stroke = Ui.LINE)
            elevation = dp(12).toFloat()
            visibility = View.GONE
            isClickable = true
        }
        val searchRow = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(16), 0, dp(12), 0)
        }
        searchRow.addView(label("🔍", 15f, Ui.MUTED))
        search = EditText(ctx).apply {
            hint = "Search or type a new name"
            textSize = 16f
            setSingleLine()
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_WORDS or InputType.TYPE_TEXT_VARIATION_PERSON_NAME
            imeOptions = EditorInfo.IME_ACTION_DONE or EditorInfo.IME_FLAG_NO_EXTRACT_UI
            filters = arrayOf(android.text.InputFilter.LengthFilter(60))
            setTextColor(Ui.TEXT)
            setHintTextColor(Ui.MUTED)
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
        panel.addView(View(ctx).apply { setBackgroundColor(Ui.LINE) }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(1)))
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
