package com.devicetrack

import android.content.Context
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.content.res.ColorStateList
import android.view.Gravity
import android.widget.TextView

/** Small shared look for the check-in screen and the app: colours, rounded shapes, flat buttons. */
object Ui {
    // Dark (check-in screen)
    const val SCRIM = 0xE60A0D12.toInt()
    const val CARD = 0xFF161B24.toInt()
    const val SURFACE = 0xFF222936.toInt()
    const val LINE = 0x26FFFFFF
    const val TEXT = 0xFFF2F4F7.toInt()
    const val MUTED = 0xFF95A0AF.toInt()
    const val ERROR = 0xFFFF8A80.toInt()

    // Light (app)
    const val BG = 0xFFF5F6F8.toInt()
    const val WHITE = 0xFFFFFFFF.toInt()
    const val INK = 0xFF111827.toInt()
    const val INK_MUTED = 0xFF6B7280.toInt()
    const val INK_LINE = 0xFFE5E7EB.toInt()

    const val ACCENT = 0xFF3B82F6.toInt()
    const val GREEN = 0xFF16A34A.toInt()
    const val AMBER = 0xFFD97706.toInt()

    fun dp(ctx: Context, v: Int) = (v * ctx.resources.displayMetrics.density).toInt()

    fun shape(ctx: Context, color: Int, radius: Int = 12, stroke: Int? = null) = GradientDrawable().apply {
        cornerRadius = dp(ctx, radius).toFloat()
        setColor(color)
        if (stroke != null) setStroke(dp(ctx, 1), stroke)
    }

    /** A flat, rounded, tappable text button. Filled = accent background; otherwise a quiet outline. */
    fun button(ctx: Context, label: String, filled: Boolean = true, dark: Boolean = true) = TextView(ctx).apply {
        text = label
        textSize = 15f
        typeface = Typeface.DEFAULT_BOLD
        gravity = Gravity.CENTER
        minHeight = dp(ctx, 46)
        setPadding(dp(ctx, 16), dp(ctx, 10), dp(ctx, 16), dp(ctx, 10))
        val bg = when {
            filled -> shape(ctx, ACCENT)
            dark -> shape(ctx, SURFACE, stroke = LINE)
            else -> shape(ctx, WHITE, stroke = INK_LINE)
        }
        setTextColor(if (filled) WHITE else if (dark) TEXT else INK)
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

    fun setEnabled(v: TextView, on: Boolean) {
        v.isEnabled = on
        v.alpha = if (on) 1f else 0.4f
    }
}
