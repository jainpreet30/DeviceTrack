package com.devicetrack

import android.content.Context
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.text.InputType
import android.text.TextUtils
import android.view.ContextThemeWrapper
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

/**
 * "Who's using this phone?" — a compact card at the bottom of the screen, drawn over every app right
 * after unlock. The dimmed area around it blocks the phone until someone checks out or picks
 * "Quick look". Pick your name from the dropdown, or add it if it's missing.
 * Needs the "Display over other apps" permission.
 */
class CheckInOverlay(
    context: Context,
    private val onPick: (DtUser) -> Unit,
    private val onAddName: (String) -> Unit,
    private val onSnooze: () -> Unit,
) {
    private val ctx = ContextThemeWrapper(context, android.R.style.Theme_Material_NoActionBar)
    private val wm = context.getSystemService(WindowManager::class.java)
    private var root: View? = null

    private lateinit var subtitle: TextView
    private lateinit var dropdown: LinearLayout
    private lateinit var dropdownText: TextView
    private lateinit var dropdownArrow: TextView
    private lateinit var options: LinearLayout
    private lateinit var optionsScroll: ScrollView
    private lateinit var checkOutBtn: TextView
    private lateinit var pickBox: LinearLayout
    private lateinit var pickArea: FrameLayout
    private var optionsTop = 0
    private lateinit var addBox: LinearLayout
    private lateinit var nameInput: EditText
    private lateinit var addBtn: TextView
    private lateinit var addToggle: TextView
    private lateinit var message: TextView

    private var users: List<DtUser> = emptyList()
    private var selected: DtUser? = null
    private var busy = false

    val isShowing: Boolean get() = root != null

    private fun dp(v: Int) = Ui.dp(ctx, v)

    fun show(state: DtState?) {
        if (root == null) {
            val view = build()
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
            root = view
            busy = false
            selected = null
        }
        bind(state)
    }

    fun dismiss() {
        root?.let {
            hideKeyboard()
            runCatching { wm.removeView(it) }
        }
        root = null
    }

    /** The server refused (or we're offline): keep the card up and say why. */
    fun showError(text: String) {
        if (root == null) return
        busy = false
        setMessage(text, error = true)
        refreshButtons()
    }

    // ---------- state ----------

    private fun bind(state: DtState?) {
        // The person who already has the phone isn't offered again ("Switch user").
        val holderId = state?.holderId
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
        renderDropdown()
        if (users.isEmpty() && !busy) setMessage("Couldn't load names. Check Wi-Fi, or add your name.")
        refreshButtons()
    }

    private fun select(u: DtUser) {
        selected = u
        setOpen(false)
        renderOptions()
        setMessage("")
        refreshButtons()
    }

    private fun setOpen(open: Boolean) {
        if (open) fitOptions()
        optionsScroll.visibility = if (open) View.VISIBLE else View.GONE
        renderDropdown()
    }

    private fun setAddOpen(open: Boolean) {
        addBox.visibility = if (open) View.VISIBLE else View.GONE
        pickBox.visibility = if (open) View.GONE else View.VISIBLE
        checkOutBtn.visibility = if (open) View.GONE else View.VISIBLE
        if (open) optionsScroll.visibility = View.GONE
        addToggle.text = if (open) "← Back to list" else "+ Add my name"
        setMessage("")
        if (open) {
            nameInput.requestFocus()
            nameInput.post {
                ctx.getSystemService(InputMethodManager::class.java).showSoftInput(nameInput, InputMethodManager.SHOW_IMPLICIT)
            }
        } else {
            nameInput.setText("")
            hideKeyboard()
        }
        refreshButtons()
    }

    private fun refreshButtons() {
        Ui.setEnabled(checkOutBtn, !busy && selected != null)
        checkOutBtn.text = if (busy) "Checking out…" else "Check out"
        Ui.setEnabled(addBtn, !busy && nameInput.text.toString().trim().length >= 2)
    }

    private fun setMessage(text: String, error: Boolean = false) {
        message.text = text
        message.setTextColor(if (error) Ui.ERROR else Ui.MUTED)
        message.visibility = if (text.isEmpty()) View.GONE else View.VISIBLE
    }

    private fun hideKeyboard() {
        if (::nameInput.isInitialized) {
            ctx.getSystemService(InputMethodManager::class.java).hideSoftInputFromWindow(nameInput.windowToken, 0)
        }
    }

    // ---------- actions ----------

    private fun confirmPick() {
        val u = selected ?: return
        if (busy) return
        busy = true
        setOpen(false)
        refreshButtons()
        onPick(u)
    }

    private fun confirmAdd() {
        val name = nameInput.text.toString().trim().replace(Regex("\\s+"), " ")
        if (busy || name.length < 2) return
        // Already in the list (any case)? Just pick that person instead of asking the server.
        users.find { it.name.equals(name, ignoreCase = true) }?.let {
            setAddOpen(false)
            select(it)
            confirmPick()
            return
        }
        busy = true
        hideKeyboard()
        setMessage("Adding $name…")
        refreshButtons()
        onAddName(name)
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

    private fun renderDropdown() {
        val open = optionsScroll.visibility == View.VISIBLE
        dropdownText.text = selected?.name ?: "Select your name"
        dropdownText.setTextColor(if (selected != null) Ui.TEXT else Ui.MUTED)
        dropdownArrow.text = if (open) "▴" else "▾"
        dropdown.background = Ui.shape(ctx, Ui.SURFACE, stroke = if (open) Ui.ACCENT else Ui.LINE)
    }

    private fun renderOptions() {
        options.removeAllViews()
        if (users.isEmpty()) {
            options.addView(label("No names yet", 16f, Ui.MUTED).apply { setPadding(dp(16), dp(14), dp(16), dp(14)) })
        }
        for (u in users) {
            val isSel = u.id == selected?.id
            options.addView(label(if (isSel) "✓  ${u.name}" else u.name, 16f, if (isSel) Ui.ACCENT else Ui.TEXT, bold = isSel).apply {
                setPadding(dp(16), dp(13), dp(16), dp(13))
                setSingleLine()
                ellipsize = TextUtils.TruncateAt.END
                setOnClickListener { select(u) }
            })
        }
        fitOptions()
    }

    /** The list floats over the screen under the field; size it to its rows, but never past the space there is. */
    private fun fitOptions() {
        val want = dp(users.size.coerceAtLeast(1) * 48 + 8)
        val room = (pickArea.height - optionsTop - dp(8)).takeIf { pickArea.height > 0 } ?: want
        val lp = optionsScroll.layoutParams as FrameLayout.LayoutParams
        lp.height = minOf(want, room)
        optionsScroll.layoutParams = lp
    }

    private fun build(): View {
        val page = object : LinearLayout(ctx) {
            // Swallow Back so the screen can't be skipped by accident.
            override fun dispatchKeyEvent(event: KeyEvent): Boolean =
                if (event.keyCode == KeyEvent.KEYCODE_BACK) {
                    if (event.action == KeyEvent.ACTION_UP) when {
                        optionsScroll.visibility == View.VISIBLE -> setOpen(false)
                        addBox.visibility == View.VISIBLE -> setAddOpen(false)
                    }
                    true
                } else super.dispatchKeyEvent(event)
        }.apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Ui.CARD)
            isFocusableInTouchMode = true
            setPadding(dp(24), dp(48), dp(24), dp(24))
            // Stay clear of the status bar, the navigation bar and (Android 11+) the keyboard.
            setOnApplyWindowInsetsListener { v, insets ->
                if (android.os.Build.VERSION.SDK_INT >= 30) {
                    val bars = insets.getInsets(android.view.WindowInsets.Type.systemBars())
                    val ime = insets.getInsets(android.view.WindowInsets.Type.ime())
                    v.setPadding(dp(24), bars.top + dp(24), dp(24), maxOf(bars.bottom, ime.bottom) + dp(16))
                }
                insets
            }
        }

        // --- header ---
        page.addView(label("Who's using\nthis phone?", 30f, Ui.TEXT, bold = true).apply { setLineSpacing(0f, 1.05f) })
        subtitle = label("", 14f, Ui.MUTED).apply { setPadding(0, dp(10), 0, 0) }
        page.addView(subtitle)

        // --- middle: the field, with the list floating over everything below it ---
        pickArea = FrameLayout(ctx)
        page.addView(pickArea, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f).apply { topMargin = dp(28) })

        val base = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        pickArea.addView(base, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))

        // Pick-from-list field.
        pickBox = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        base.addView(pickBox, lp())
        pickBox.addView(label("YOUR NAME", 11f, Ui.MUTED, bold = true).apply { letterSpacing = 0.08f; setPadding(dp(2), 0, 0, dp(8)) })
        dropdownText = label("", 17f, Ui.TEXT).apply { setSingleLine(); ellipsize = TextUtils.TruncateAt.END }
        dropdownArrow = label("▾", 18f, Ui.MUTED)
        dropdown = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(16), 0, dp(16), 0)
            addView(dropdownText, lp(0, weight = 1f))
            addView(dropdownArrow)
            setOnClickListener { if (!busy) setOpen(optionsScroll.visibility != View.VISIBLE) }
        }
        pickBox.addView(dropdown, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(FIELD_H)))

        // Add-my-name field: sits where the dropdown was, near the top, so the keyboard never covers it.
        addBox = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; visibility = View.GONE }
        base.addView(addBox, lp())
        addBox.addView(label("ADD YOUR NAME", 11f, Ui.MUTED, bold = true).apply { letterSpacing = 0.08f; setPadding(dp(2), 0, 0, dp(8)) })
        val addRow = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        addBox.addView(addRow, lp())
        nameInput = EditText(ctx).apply {
            hint = "Your full name"
            textSize = 17f
            setSingleLine()
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_WORDS or InputType.TYPE_TEXT_VARIATION_PERSON_NAME
            imeOptions = EditorInfo.IME_ACTION_DONE
            filters = arrayOf(android.text.InputFilter.LengthFilter(60))
            setTextColor(Ui.TEXT)
            setHintTextColor(Ui.MUTED)
            background = Ui.shape(ctx, Ui.SURFACE, stroke = Ui.ACCENT)
            setPadding(dp(16), 0, dp(16), 0)
            addTextChangedListener(object : android.text.TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
                override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
                override fun afterTextChanged(s: android.text.Editable?) = refreshButtons()
            })
            setOnEditorActionListener { _, id, _ -> if (id == EditorInfo.IME_ACTION_DONE) { confirmAdd(); true } else false }
        }
        addRow.addView(nameInput, LinearLayout.LayoutParams(0, dp(FIELD_H), 1f))
        addBtn = Ui.button(ctx, "Add").apply { setOnClickListener { confirmAdd() } }
        addRow.addView(addBtn, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(FIELD_H)).apply { leftMargin = dp(10) })
        addBox.addView(label("You'll be added to the list and checked out.", 13f, Ui.MUTED).apply { setPadding(dp(2), dp(10), 0, 0) })

        message = label("", 14f, Ui.MUTED).apply { setPadding(dp(2), dp(12), dp(2), 0); visibility = View.GONE }
        base.addView(message)

        // The list: drawn over the screen below the field, so nothing else moves when it opens.
        options = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setPadding(0, dp(4), 0, dp(4)) }
        optionsScroll = ScrollView(ctx).apply {
            addView(options)
            background = Ui.shape(ctx, Ui.SURFACE, stroke = Ui.LINE)
            elevation = dp(12).toFloat()
            visibility = View.GONE
            isVerticalScrollBarEnabled = true
        }
        optionsTop = dp(FIELD_H) + dp(8) + dp(22) // field + gap + "YOUR NAME" label
        pickArea.addView(optionsScroll, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(200)).apply { topMargin = optionsTop })

        // --- bottom: the main button, then the two small links ---
        checkOutBtn = Ui.button(ctx, "Check out").apply { textSize = 16f; setOnClickListener { confirmPick() } }
        page.addView(checkOutBtn, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(54)))
        val footer = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        page.addView(footer, lp(top = dp(6)))
        addToggle = Ui.link(ctx, "+ Add my name").apply {
            setOnClickListener { if (!busy) setAddOpen(addBox.visibility != View.VISIBLE) }
        }
        footer.addView(addToggle)
        footer.addView(View(ctx), LinearLayout.LayoutParams(0, 0, 1f))
        footer.addView(Ui.link(ctx, "Quick look · 5 min", Ui.MUTED).apply { setOnClickListener { if (!busy) onSnooze() } })

        setAddOpen(false)
        return page
    }

    private companion object {
        const val FIELD_H = 56
    }
}
