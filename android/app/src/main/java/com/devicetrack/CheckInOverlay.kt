package com.devicetrack

import android.content.Context
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.text.InputType
import android.view.ContextThemeWrapper
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

/**
 * Full-screen "Who's using this phone?" screen, drawn over every app right after unlock.
 * Pick your name from the dropdown, or add it if it's missing. It stays until someone
 * checks out or chooses "Just a quick look". Needs the "Display over other apps" permission.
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
    private lateinit var dropdown: TextView
    private lateinit var options: LinearLayout
    private lateinit var optionsScroll: ScrollView
    private lateinit var checkOutBtn: Button
    private lateinit var addToggle: TextView
    private lateinit var addBox: LinearLayout
    private lateinit var nameInput: EditText
    private lateinit var addBtn: Button
    private lateinit var message: TextView

    private var users: List<DtUser> = emptyList()
    private var selected: DtUser? = null
    private var busy = false

    val isShowing: Boolean get() = root != null

    private fun dp(v: Int) = (v * ctx.resources.displayMetrics.density).toInt()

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

    /** The server refused (or we're offline): keep the screen up and say why. */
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
            state?.officeName ?: "Not on an office network",
        )
        subtitle.text = if (state == null) "Offline — showing the last known list" else parts.joinToString(" · ")
        renderOptions()
        renderDropdown()
        if (users.isEmpty() && !busy) {
            setMessage("Couldn't load the developer list. Check the Wi-Fi, add your name below, or tap “Just a quick look”.")
        }
        refreshButtons()
    }

    private fun select(u: DtUser) {
        selected = u
        setOpen(false)
        renderDropdown()
        setMessage("")
        refreshButtons()
    }

    private fun setOpen(open: Boolean) {
        optionsScroll.visibility = if (open) View.VISIBLE else View.GONE
        renderDropdown()
        if (open) setAddOpen(false)
    }

    private fun setAddOpen(open: Boolean) {
        addBox.visibility = if (open) View.VISIBLE else View.GONE
        addToggle.text = if (open) "Cancel" else "+  My name isn't in the list"
        if (open) {
            optionsScroll.visibility = View.GONE
            renderDropdown()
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
        checkOutBtn.isEnabled = !busy && selected != null
        checkOutBtn.alpha = if (checkOutBtn.isEnabled) 1f else 0.45f
        checkOutBtn.text = selected?.let { "Check out to ${it.name}" } ?: "Check out"
        val name = nameInput.text.toString().trim()
        addBtn.isEnabled = !busy && name.length >= 2
        addBtn.alpha = if (addBtn.isEnabled) 1f else 0.45f
    }

    private fun setMessage(text: String, error: Boolean = false) {
        message.text = text
        message.setTextColor(if (error) 0xFFFF8A80.toInt() else 0xFFB0B8C4.toInt())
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
        setMessage("Checking out to ${u.name}…")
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

    private fun rounded(color: Int, stroke: Int? = null) = GradientDrawable().apply {
        cornerRadius = dp(12).toFloat()
        setColor(color)
        if (stroke != null) setStroke(dp(1), stroke)
    }

    private fun fullWidth(top: Int = 0) =
        LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = top }

    private fun renderDropdown() {
        val open = optionsScroll.visibility == View.VISIBLE
        val name = selected?.name
        dropdown.text = "${name ?: "Select your name"}   ${if (open) "▲" else "▼"}"
        dropdown.setTextColor(if (name != null) 0xFFFFFFFF.toInt() else 0xFF9AA4B2.toInt())
    }

    private fun renderOptions() {
        options.removeAllViews()
        if (users.isEmpty()) {
            options.addView(label("No names yet.", 15f, 0xFF9AA4B2.toInt()).apply { setPadding(dp(18), dp(14), dp(18), dp(14)) })
            return
        }
        for (u in users) {
            val isSel = u.id == selected?.id
            options.addView(TextView(ctx).apply {
                text = if (isSel) "✓  ${u.name}" else u.name
                textSize = 18f
                setTextColor(0xFFFFFFFF.toInt())
                if (isSel) typeface = Typeface.DEFAULT_BOLD
                setPadding(dp(18), dp(14), dp(18), dp(14))
                setOnClickListener { select(u); renderOptions() }
            })
        }
    }

    private fun build(): View {
        val box = object : LinearLayout(ctx) {
            // Swallow Back so the screen can't be skipped by accident.
            override fun dispatchKeyEvent(event: KeyEvent): Boolean =
                if (event.keyCode == KeyEvent.KEYCODE_BACK && event.action == KeyEvent.ACTION_UP) {
                    when {
                        optionsScroll.visibility == View.VISIBLE -> setOpen(false)
                        addBox.visibility == View.VISIBLE -> setAddOpen(false)
                    }
                    true
                } else if (event.keyCode == KeyEvent.KEYCODE_BACK) true
                else super.dispatchKeyEvent(event)
        }.apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(0xFF101620.toInt())
            setPadding(dp(24), dp(56), dp(24), dp(24))
            isFocusableInTouchMode = true
        }
        box.addView(label("Who's using this phone?", 26f, 0xFFFFFFFF.toInt(), bold = true))
        subtitle = label("", 15f, 0xFFB0B8C4.toInt()).apply { setPadding(0, dp(6), 0, dp(20)) }
        box.addView(subtitle)

        // Everything between the title and "Just a quick look" scrolls, so the keyboard never hides it.
        val body = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        box.addView(ScrollView(ctx).apply {
            isFillViewport = true
            addView(body)
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f)
        })

        // Dropdown field + its list.
        body.addView(label("Your name", 13f, 0xFF9AA4B2.toInt()).apply { setPadding(dp(4), 0, 0, dp(6)) })
        dropdown = TextView(ctx).apply {
            textSize = 19f
            setPadding(dp(18), dp(16), dp(18), dp(16))
            background = rounded(0x26FFFFFF, 0x40FFFFFF)
            layoutParams = fullWidth()
            setOnClickListener { if (!busy) setOpen(optionsScroll.visibility != View.VISIBLE) }
        }
        body.addView(dropdown)
        options = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setPadding(0, dp(4), 0, dp(4)) }
        optionsScroll = ScrollView(ctx).apply {
            addView(options)
            background = rounded(0xFF1E2633.toInt(), 0x40FFFFFF)
            visibility = View.GONE
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(300)).apply { topMargin = dp(6) }
        }
        body.addView(optionsScroll)

        checkOutBtn = Button(ctx).apply {
            textSize = 17f
            layoutParams = fullWidth(dp(14))
            setOnClickListener { confirmPick() }
        }
        body.addView(checkOutBtn)

        // "My name isn't in the list" → name field + Add button.
        addToggle = label("", 16f, 0xFF8AB4F8.toInt(), bold = true).apply {
            setPadding(dp(4), dp(22), dp(4), dp(10))
            setOnClickListener { if (!busy) setAddOpen(addBox.visibility != View.VISIBLE) }
        }
        body.addView(addToggle)
        addBox = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; visibility = View.GONE }
        nameInput = EditText(ctx).apply {
            hint = "Your full name"
            setSingleLine()
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_WORDS or InputType.TYPE_TEXT_VARIATION_PERSON_NAME
            imeOptions = EditorInfo.IME_ACTION_DONE
            filters = arrayOf(android.text.InputFilter.LengthFilter(60))
            setTextColor(0xFFFFFFFF.toInt())
            setHintTextColor(0xFF7D8794.toInt())
            addTextChangedListener(object : android.text.TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
                override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
                override fun afterTextChanged(s: android.text.Editable?) = refreshButtons()
            })
            setOnEditorActionListener { _, id, _ -> if (id == EditorInfo.IME_ACTION_DONE) { confirmAdd(); true } else false }
        }
        addBox.addView(nameInput)
        addBtn = Button(ctx).apply {
            text = "Add me and check out"
            textSize = 17f
            layoutParams = fullWidth(dp(8))
            setOnClickListener { confirmAdd() }
        }
        addBox.addView(addBtn)
        body.addView(addBox)

        message = label("", 15f, 0xFFB0B8C4.toInt()).apply { setPadding(dp(4), dp(14), dp(4), 0); visibility = View.GONE }
        body.addView(message)

        box.addView(Button(ctx).apply {
            text = "Just a quick look (5 min)"
            layoutParams = fullWidth(dp(12))
            setOnClickListener { if (!busy) onSnooze() }
        })

        setAddOpen(false)
        return box
    }
}
