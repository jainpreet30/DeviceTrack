package com.devicetrack

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Starts the tracker after a reboot or an app update, so nobody has to open the app. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) {
            if (Prefs(context).enrolled) TrackerService.start(context, TrackerService.ACTION_REFRESH)
        }
    }
}
