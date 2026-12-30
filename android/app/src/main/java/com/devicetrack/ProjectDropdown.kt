package com.devicetrack

import android.content.Context
import android.graphics.Typeface
import android.text.Editable
import android.text.InputFilter
import android.text.InputType
import android.text.TextUtils
import android.text.TextWatcher
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

/**
 * The project list on the status screen: it floats under the Project field and looks like the name list of the check-in
 * screen, with a search box, then the projects, then "Create". Lives in [frame], over the page, so nothing moves.
 */
class ProjectDropdown(
    private val frame: FrameLayout,
    private val onPick: (DtProject?) -> Unit,
    private val onToggle: () -> Unit,
) {
    private val ctx: Context = frame.context
    private var all = emptyList<DtProject>()
    private var selected: DtProject? = null
    private var canAdd = false
    /** The field it hangs under. The page is redrawn now and then, so it changes. */
    private var field: View? = null

    private val search = EditText(ctx)
    private val options = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setPadding(0, dp(4), 0, dp(4)) }
    /** Catches taps outside the list: they close it. */
    private val outside = View(ctx).apply { visibility = View.GONE; setOnClickListener { close() } }
    private val panel = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
        background = Ui.shape(ctx, Ui.WHITE, stroke = Ui.INK_LINE)
        elevation = dp(12).toFloat()
        visibility = View.GONE
        isClickable = true
    }

    val isOpen get() = panel.visibility == View.VISIBLE

    init {
        search.apply {
            textSize = 16f
            setSingleLine()
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
            imeOptions = EditorInfo.IME_ACTION_DONE or EditorInfo.IME_FLAG_NO_EXTRACT_UI
            filters = arrayOf(InputFilter.LengthFilter(Limits.PROJECT))
            setTextColor(Ui.INK)
            setHintTextColor(Ui.INK_MUTED)
            background = null
            setPadding(dp(10), 0, 0, 0)
            addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
                override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
                override fun afterTextChanged(s: Editable?) = renderOptions()
            })
            setOnEditorActionListener { _, id, _ -> if (id == EditorInfo.IME_ACTION_DONE) { submit(); true } else false }
        }
        val searchRow = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(16), 0, dp(12), 0)
            addView(TextView(ctx).apply { text = "🔍"; textSize = 15f; setTextColor(Ui.INK_MUTED) })
            addView(search, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 1f))
        }
        val wide = ViewGroup.LayoutParams.MATCH_PARENT
        panel.addView(searchRow, LinearLayout.LayoutParams(wide, dp(SEARCH_H)))
        panel.addView(View(ctx).apply { setBackgroundColor(Ui.INK_LINE) }, LinearLayout.LayoutParams(wide, dp(1)))
        panel.addView(ScrollView(ctx).apply { addView(options) }, LinearLayout.LayoutParams(wide, 0, 1f))
        frame.addView(outside, FrameLayout.LayoutParams(wide, wide))
        frame.addView(panel, FrameLayout.LayoutParams(wide, dp(200)))
        // The keyboard came or went, or the phone was rotated.
        frame.addOnLayoutChangeListener { v, _, _, _, _, _, _, _, _ -> v.post { fit() } }
    }

    /** The page was drawn again: newest projects, and the new field. Null: there's no field any more. */
    fun bind(state: DtState?, field: View?) {
        this.field = field
        if (field == null || state == null) return close()
        all = state.projects.orEmpty().sortedBy { it.name.lowercase() }
        selected = state.project
        canAdd = state.canAddProjects
        if (isOpen) {
            renderOptions()
            field.post { fit() }
        }
    }

    fun toggle() {
        if (isOpen) return close()
        search.hint = if (canAdd) "Search or type a new project" else "Search projects"
        panel.visibility = View.VISIBLE
        outside.visibility = View.VISIBLE
        renderOptions()
        onToggle()
    }

    fun close() {
        if (!isOpen) return
        panel.visibility = View.GONE
        outside.visibility = View.GONE
        ctx.getSystemService(InputMethodManager::class.java).hideSoftInputFromWindow(search.windowToken, 0)
        search.setText("")
        search.clearFocus()
        onToggle()
    }

    private fun dp(v: Int) = Ui.dp(ctx, v)
    private fun query() = search.text.toString().trim().replace(Regex("\\s+"), " ")
    private fun matches(q: String) = all.filter { it.name.contains(q, ignoreCase = true) }
    private fun canCreate(q: String) = canAdd && q.isNotEmpty() && all.none { it.name.equals(q, ignoreCase = true) }

    private fun pick(p: DtProject?) {
        close()
        if (p?.id != selected?.id) onPick(p)
    }

    /** ✓ on the keyboard: pick the only match, or create it when nothing matches. */
    private fun submit() {
        val q = query()
        val found = matches(q)
        when {
            q.isNotEmpty() && found.size == 1 -> pick(found[0])
            found.isEmpty() && canCreate(q) -> pick(Api.newProject(q))
            else -> ctx.getSystemService(InputMethodManager::class.java).hideSoftInputFromWindow(search.windowToken, 0)
        }
    }

    private fun row(t: String, color: Int, bold: Boolean = false, onClick: (() -> Unit)? = null) {
        options.addView(TextView(ctx).apply {
            text = t
            textSize = 16f
            setTextColor(color)
            if (bold) typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(16), 0, dp(16), 0)
            setSingleLine()
            ellipsize = TextUtils.TruncateAt.MIDDLE
            if (onClick != null) setOnClickListener { onClick() }
        }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(ROW_H)))
    }

    private fun renderOptions() {
        options.removeAllViews()
        val q = query()
        val found = matches(q)
        fun choice(name: String, on: Boolean, p: DtProject?) =
            row(if (on) "✓  $name" else name, if (on) Ui.ACCENT else Ui.INK, on) { pick(p) }
        if (q.isEmpty()) choice("No project", selected == null, null)
        for (p in found) choice(p.name, p.id == selected?.id, p)
        if (canCreate(q)) row("+  Create “$q”", Ui.ACCENT, bold = true) { pick(Api.newProject(q)) }
        else if (found.isEmpty() && q.isNotEmpty()) row("No project with that name", Ui.INK_MUTED)
        if (canAdd && search.length() >= Limits.PROJECT) row("Project names can be up to ${Limits.PROJECT} characters", Ui.INK_MUTED)
        fit()
    }

    /** Under its field and as tall as its rows, but it always ends above the keyboard. Too little room: it moves up. */
    private fun fit() {
        val f = field ?: return
        if (!isOpen || frame.height == 0 || f.height == 0) return
        val at = IntArray(2)
        val base = IntArray(2)
        f.getLocationInWindow(at)
        frame.getLocationInWindow(base)
        val room = frame.height - frame.paddingTop - frame.paddingBottom
        val under = at[1] - base[1] - frame.paddingTop + f.height + dp(8)
        val want = dp(SEARCH_H + 1 + options.childCount * ROW_H + 8)
        val end = room - dp(12)
        val atLeast = minOf(want, dp(SEARCH_H + 1 + 3 * ROW_H + 8))
        val top = minOf(under, end - atLeast).coerceAtLeast(dp(8))
        val height = minOf(want, end - top).coerceAtLeast(dp(SEARCH_H + ROW_H))
        val left = at[0] - base[0]
        val lp = panel.layoutParams as FrameLayout.LayoutParams
        if (lp.topMargin != top || lp.height != height || lp.leftMargin != left || lp.width != f.width) {
            lp.topMargin = top
            lp.height = height
            lp.leftMargin = left
            lp.width = f.width
            panel.layoutParams = lp
        }
    }

    private companion object {
        const val SEARCH_H = 52
        const val ROW_H = 48
    }
}
