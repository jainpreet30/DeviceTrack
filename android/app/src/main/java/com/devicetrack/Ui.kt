package com.devicetrack

import android.content.Context
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.content.res.ColorStateList
import android.text.TextUtils
import android.os.Build
import android.view.Gravity
import android.view.View
import android.widget.LinearLayout
import android.widget.TextView

/** Small shared look for the check-in screen and the app: colours, rounded shapes, flat buttons. */
object Ui {
    // One light theme for every screen
    const val BG = 0xFFF5F6F8.toInt()
    const val WHITE = 0xFFFFFFFF.toInt()
    const val INK = 0xFF111827.toInt()
    const val INK_MUTED = 0xFF6B7280.toInt()
    const val INK_LINE = 0xFFE5E7EB.toInt()

    const val ACCENT = 0xFF3B82F6.toInt()
    const val GREEN = 0xFF16A34A.toInt()
    const val AMBER = 0xFFD97706.toInt()
    const val ERROR = 0xFFDC2626.toInt()

    /** Dark status and navigation bar icons, to go with the light background. */
    @Suppress("DEPRECATION")
    val LIGHT_BARS = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or
        (if (Build.VERSION.SDK_INT >= 27) View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR else 0)

    fun dp(ctx: Context, v: Int) = (v * ctx.resources.displayMetrics.density).toInt()

    fun shape(ctx: Context, color: Int, radius: Int = 12, stroke: Int? = null) = GradientDrawable().apply {
        cornerRadius = dp(ctx, radius).toFloat()
        setColor(color)
        if (stroke != null) setStroke(dp(ctx, 1), stroke)
    }

    /** A flat, rounded, tappable text button. Filled = accent background; otherwise a quiet outline. */
    fun button(ctx: Context, label: String, filled: Boolean = true) = TextView(ctx).apply {
        text = label
        textSize = 15f
        typeface = Typeface.DEFAULT_BOLD
        gravity = Gravity.CENTER
        minHeight = dp(ctx, 46)
        setPadding(dp(ctx, 16), dp(ctx, 10), dp(ctx, 16), dp(ctx, 10))
        val bg = if (filled) shape(ctx, ACCENT) else shape(ctx, WHITE, stroke = INK_LINE)
        setTextColor(if (filled) WHITE else INK)
        background = RippleDrawable(ColorStateList.valueOf(0x33FFFFFF), bg, null)
        isClickable = true
        isFocusable = true
    }

    /** Small text link, e.g. "+ Add my name". */
    fun link(ctx: Context, label: String, color: Int = ACCENT) = TextView(ctx).apply {
        text = label
        textSize = 14f
        typeface = Typeface.DEFAULT_BOLD
        setTextColor(color)
        setPadding(dp(ctx, 4), dp(ctx, 10), dp(ctx, 4), dp(ctx, 10))
        isClickable = true
    }

    /** Fills [row] with one button per office, side by side; the chosen one is filled in. */
    fun officeButtons(row: LinearLayout, offices: List<DtOffice>, selected: String?, onPick: (String) -> Unit) {
        val ctx = row.context
        row.removeAllViews()
        offices.forEachIndexed { i, o ->
            val on = o.id == selected
            val v = TextView(ctx).apply {
                text = o.name
                textSize = 16f
                typeface = Typeface.DEFAULT_BOLD
                setTextColor(if (on) WHITE else INK)
                gravity = Gravity.CENTER
                setSingleLine()
                ellipsize = TextUtils.TruncateAt.END
                background = shape(ctx, if (on) ACCENT else WHITE, stroke = if (on) ACCENT else INK_LINE)
                isSelected = on
                setOnClickListener { onPick(o.id) }
            }
            row.addView(v, LinearLayout.LayoutParams(0, dp(ctx, 52), 1f).apply { if (i > 0) leftMargin = dp(ctx, 10) })
        }
    }

    fun setEnabled(v: TextView, on: Boolean) {
        v.isEnabled = on
        v.alpha = if (on) 1f else 0.4f
    }
}
