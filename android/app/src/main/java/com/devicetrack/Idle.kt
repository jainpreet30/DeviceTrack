package com.devicetrack

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.SystemClock
import android.provider.Settings

/**
 * How long the phone has gone without being used (unlocked with the screen on). After a couple of hours
 * [TrackerService] returns it. An alarm wakes the phone for that, because timers stop while it sleeps.
 */
object Idle {
    private fun sp(ctx: Context) = ctx.applicationContext.getSharedPreferences("idle", Context.MODE_PRIVATE)
    private fun boot(ctx: Context) = Settings.Global.getInt(ctx.contentResolver, Settings.Global.BOOT_COUNT, 0)

    /** Someone is using it, or just stopped. */
    fun used(ctx: Context) = sp(ctx).edit()
        .putLong("elapsed", SystemClock.elapsedRealtime()).putLong("wall", System.currentTimeMillis())
        .putInt("boot", boot(ctx)).apply()

    /** A new holder starts with a full countdown, even if the phone was lying around (checked out from the dashboard). */
    fun holder(ctx: Context, name: String?) {
        if (sp(ctx).getString("holder", null) == name && sp(ctx).contains("wall")) return
        sp(ctx).edit().putString("holder", name).apply()
        used(ctx)
    }

    /** Uses the time since boot, so changing the date on a test phone doesn't matter. Only a restart needs the clock. */
    fun forMs(ctx: Context): Long {
        val p = sp(ctx)
        val ms = if (p.getInt("boot", -1) == boot(ctx)) SystemClock.elapsedRealtime() - p.getLong("elapsed", 0)
        else System.currentTimeMillis() - p.getLong("wall", 0)
        return ms.coerceAtLeast(0)
    }

    private fun alarm(ctx: Context) = PendingIntent.getForegroundService(
        ctx, 5, Intent(ctx, TrackerService::class.java).setAction(TrackerService.ACTION_IDLE),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    fun checkIn(ctx: Context, ms: Long) = ctx.getSystemService(AlarmManager::class.java)
        .setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + ms, alarm(ctx))

    fun cancel(ctx: Context) = ctx.getSystemService(AlarmManager::class.java).cancel(alarm(ctx))
}
