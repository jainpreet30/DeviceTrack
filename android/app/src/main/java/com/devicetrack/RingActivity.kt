package com.devicetrack

import android.app.Activity
import android.graphics.Typeface
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.TextView

/** Shown while the phone rings, also over the lock screen. It doesn't unlock anything. */
class RingActivity : Activity() {
    companion object {
        private var current: RingActivity? = null
        fun close() { current?.finishAndRemoveTask() }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!TrackerService.ringing) return finishAndRemoveTask() // opened too late
        current = this
        if (Build.VERSION.SDK_INT >= 27) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        } else {
            @Suppress("DEPRECATION")
            window.addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON)
        }
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        window.attributes = window.attributes.apply { screenBrightness = 1f }
        window.statusBarColor = Ui.BG
        window.navigationBarColor = Ui.BG
        @Suppress("DEPRECATION")
        window.decorView.systemUiVisibility = Ui.LIGHT_BARS
        fun dp(v: Int) = Ui.dp(this, v)
        fun line(s: String, size: Float, color: Int, bold: Boolean = false) = TextView(this).apply {
            text = s
            textSize = size
            setTextColor(color)
            gravity = Gravity.CENTER
            if (bold) typeface = Typeface.DEFAULT_BOLD
        }
        val wide = { top: Int -> LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(top) } }
        setContentView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Ui.BG)
            setPadding(dp(24), dp(24), dp(24), dp(24))
            addView(line("Someone is looking for this phone", 28f, Ui.INK, bold = true), wide(0))
            addView(line(Prefs(this@RingActivity).state()?.deviceName.orEmpty(), 16f, Ui.INK_MUTED), wide(8))
            addView(Ui.button(this@RingActivity, "Found it").apply {
                textSize = 20f
                minHeight = dp(72)
                setOnClickListener { TrackerService.start(this@RingActivity, TrackerService.ACTION_FOUND) }
            }, wide(36))
        })
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() = Unit // "Found it" stops the noise

    override fun onDestroy() {
        if (current === this) current = null
        super.onDestroy()
    }
}
