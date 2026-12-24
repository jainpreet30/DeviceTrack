package com.devicetrack

import android.app.Activity
import android.app.Dialog
import android.graphics.Typeface
import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.LinearLayout
import android.widget.TextView

/**
 * Full-screen "Returning this phone?", the counterpart of [CheckInOverlay]. The office it was taken
 * from is already selected, so returning it there is one tap.
 */
class ReturnScreen(
    private val activity: Activity,
    private val onReturn: (officeId: String) -> Unit,
    private val onCancel: () -> Unit,
) {
    private var dialog: Dialog? = null
    private lateinit var officeRow: LinearLayout
    private lateinit var message: TextView
    private lateinit var returnBtn: TextView
    private var offices: List<DtOffice> = emptyList()
    private var office: String? = null
    private var busy = false

    val isShowing: Boolean get() = dialog != null

    private fun dp(v: Int) = Ui.dp(activity, v)

    fun show(state: DtState) {
        if (isShowing) return
        busy = false
        offices = state.offices
        // Where the phone was checked in, or else the holder's own office.
        office = listOf(state.officeId, state.users.find { it.id == state.holderId }?.office)
            .firstOrNull { id -> offices.any { it.id == id } }
        dialog = Dialog(activity, android.R.style.Theme_Material_Light_NoActionBar).apply {
            setContentView(build(state))
            window?.apply {
                setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
                statusBarColor = Ui.BG
                navigationBarColor = Ui.BG
                @Suppress("DEPRECATION")
                decorView.systemUiVisibility = Ui.LIGHT_BARS
            }
            setOnCancelListener { dialog = null; onCancel() } // Back
            show()
        }
        refresh()
    }

    fun dismiss() {
        dialog?.let { runCatching { it.dismiss() } }
        dialog = null
    }

    fun showError(text: String) {
        busy = false
        message.text = text
        message.visibility = View.VISIBLE
        refresh()
    }

    private fun refresh() {
        Ui.officeButtons(officeRow, offices, office) {
            if (!busy) {
                office = it
                refresh()
            }
        }
        returnBtn.text = if (busy) "Returning…" else "Return"
        Ui.setEnabled(returnBtn, !busy && office != null)
        dialog?.setCancelable(!busy)
    }

    private fun label(t: String, size: Float, color: Int, bold: Boolean = false) = TextView(activity).apply {
        text = t
        textSize = size
        setTextColor(color)
        if (bold) typeface = Typeface.DEFAULT_BOLD
    }

    private fun build(state: DtState): View {
        val match = ViewGroup.LayoutParams.MATCH_PARENT
        val wrap = ViewGroup.LayoutParams.WRAP_CONTENT
        val page = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Ui.BG)
            setPadding(dp(24), dp(24), dp(24), dp(16))
        }
        page.addView(label("Returning\nthis phone?", 30f, Ui.INK, bold = true).apply { setLineSpacing(0f, 1.05f) })
        val sub = listOfNotNull(state.holderName?.let { "With $it" }, state.deviceName.ifEmpty { null }).joinToString("  ·  ")
        page.addView(label(sub, 14f, Ui.INK_MUTED).apply {
            setPadding(0, dp(10), 0, 0)
            maxLines = 2
            ellipsize = TextUtils.TruncateAt.END
        })
        page.addView(label("LEAVING IT IN", 11f, Ui.INK_MUTED, bold = true).apply {
            letterSpacing = 0.08f
            setPadding(dp(2), dp(28), 0, dp(8))
        })
        officeRow = LinearLayout(activity).apply { orientation = LinearLayout.HORIZONTAL }
        page.addView(officeRow, LinearLayout.LayoutParams(match, wrap))
        message = label("", 14f, Ui.ERROR).apply { setPadding(dp(2), dp(12), dp(2), 0); visibility = View.GONE }
        page.addView(message)
        page.addView(View(activity), LinearLayout.LayoutParams(0, 0, 1f))

        returnBtn = Ui.button(activity, "Return").apply {
            textSize = 16f
            setOnClickListener {
                val id = office
                if (!busy && id != null) {
                    busy = true
                    message.visibility = View.GONE
                    refresh()
                    onReturn(id)
                }
            }
        }
        page.addView(returnBtn, LinearLayout.LayoutParams(match, dp(54)))
        val footer = LinearLayout(activity).apply { gravity = Gravity.CENTER }
        footer.addView(Ui.link(activity, "Cancel", Ui.INK_MUTED).apply { setOnClickListener { if (!busy) dialog?.cancel() } })
        page.addView(footer, LinearLayout.LayoutParams(match, wrap).apply { topMargin = dp(6) })
        return page
    }
}
