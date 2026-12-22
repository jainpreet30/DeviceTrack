package com.devicetrack

import android.content.Context
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.text.Editable
import android.text.TextWatcher
import android.view.ContextThemeWrapper
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

/**
 * Full-screen "Who's using this phone?" screen, drawn over every app right after unlock.
 * It stays until a developer picks their name or chooses "Just a quick look".
 * Needs the "Display over other apps" permission.
 */
class CheckInOverlay(
    context: Context,
    private val onPick: (DtUser) -> Unit,
    private val onSnooze: () -> Unit,
) {
    private val ctx = ContextThemeWrapper(context, android.R.style.Theme_Material_NoActionBar)
    private val wm = context.getSystemService(WindowManager::class.java)
    private var root: View? = null
    private lateinit var subtitle: TextView
    private lateinit var search: EditText
    private lateinit var list: LinearLayout
    private var users: List<DtUser> = emptyList()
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
        }
        bind(state)
    }

    fun dismiss() {
        root?.let { runCatching { wm.removeView(it) } }
        root = null
    }

    private fun bind(state: DtState?) {
        users = state?.users ?: users
        val parts = listOfNotNull(
            state?.deviceName?.takeIf { it.isNotEmpty() },
            state?.officeName ?: "Not on an office network",
        )
        subtitle.text = if (state == null) "Offline — showing the last known list" else parts.joinToString(" · ")
        renderList()
    }

    private fun renderList() {
        list.removeAllViews()
        val q = search.text.toString().trim().lowercase()
        val shown = users.filter { q.isEmpty() || it.name.lowercase().contains(q) }
        if (users.isEmpty()) {
            list.addView(label("Couldn't load the developer list. Check the Wi-Fi, or tap “Just a quick look”.", 15f, 0xFFB0B8C4.toInt()))
            return
        }
        if (shown.isEmpty()) list.addView(label("No one matches “$q”.", 15f, 0xFFB0B8C4.toInt()))
        for (u in shown) {
            list.addView(TextView(ctx).apply {
                text = u.name
                textSize = 19f
                setTextColor(0xFFFFFFFF.toInt())
                setPadding(dp(18), dp(16), dp(18), dp(16))
                background = GradientDrawable().apply {
                    cornerRadius = dp(12).toFloat()
                    setColor(0x26FFFFFF)
                }
                layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
                    .apply { bottomMargin = dp(8) }
                setOnClickListener {
                    if (busy) return@setOnClickListener
                    busy = true
                    subtitle.text = "Checking out to ${u.name}…"
                    onPick(u)
                }
            })
        }
    }

    private fun label(t: String, size: Float, color: Int, bold: Boolean = false) = TextView(ctx).apply {
        text = t
        textSize = size
        setTextColor(color)
        if (bold) typeface = Typeface.DEFAULT_BOLD
    }

    private fun build(): View {
        val box = object : LinearLayout(ctx) {
            // Swallow Back so the screen can't be skipped by accident.
            override fun dispatchKeyEvent(event: KeyEvent): Boolean =
                if (event.keyCode == KeyEvent.KEYCODE_BACK) true else super.dispatchKeyEvent(event)
        }.apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(0xF5101620.toInt())
            setPadding(dp(24), dp(56), dp(24), dp(24))
            isFocusableInTouchMode = true
        }
        box.addView(label("Who's using this phone?", 26f, 0xFFFFFFFF.toInt(), bold = true))
        subtitle = label("", 15f, 0xFFB0B8C4.toInt()).apply { setPadding(0, dp(6), 0, dp(16)) }
        box.addView(subtitle)

        search = EditText(ctx).apply {
            hint = "Search your name"
            setSingleLine()
            setTextColor(0xFFFFFFFF.toInt())
            setHintTextColor(0xFF7D8794.toInt())
            addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
                override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
                override fun afterTextChanged(s: Editable?) = renderList()
            })
        }
        box.addView(search)

        list = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setPadding(0, dp(12), 0, dp(12)) }
        box.addView(ScrollView(ctx).apply {
            addView(list)
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f)
        })

        box.addView(Button(ctx).apply {
            text = "Just a quick look (5 min)"
            setOnClickListener { onSnooze() }
        })
        return box
    }
}
