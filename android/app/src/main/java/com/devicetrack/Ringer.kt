package com.devicetrack

import android.content.Context
import android.content.Intent
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.VibrationEffect
import android.os.Vibrator
import kotlin.math.PI
import kotlin.math.sin

/**
 * "Ring phone" on the dashboard: a loud alarm, vibration and a blinking light, also when the phone is locked or
 * silent. Stops at "Found it", when it's unlocked, on the dashboard, or after two minutes. Main thread only.
 *
 * [onEnd]: "found", "timeout", or null when the dashboard stopped it.
 */
class Ringer(private val ctx: Context, private val onEnd: (String?) -> Unit) {
    private companion object {
        const val RING_MS = 2 * 60 * 1000L
        const val RATE = 44100
    }

    private val main = Handler(Looper.getMainLooper())
    private val audio = ctx.getSystemService(AudioManager::class.java)
    private val camera = ctx.getSystemService(CameraManager::class.java)
    @Suppress("DEPRECATION")
    private val vibrator = ctx.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
    private val awake = ctx.getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "DeviceTrack:ring")
    // An alarm: heard on silent and in Do Not Disturb (unless that blocks alarms too).
    private val alarm = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build()
    private val focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT).setAudioAttributes(alarm).build()
    private var track: AudioTrack? = null
    private var volumeBefore: Int? = null
    private var torch: String? = null
    private var lit = false

    var on = false
        private set

    private val timeout = Runnable { end("timeout") }
    private val blink = object : Runnable {
        override fun run() {
            light(!lit)
            main.postDelayed(this, 500)
        }
    }

    // Each part on its own: a phone without a light (or with the camera in use) still rings.
    fun start() {
        if (on) return
        on = true
        awake.acquire(RING_MS + 10_000)
        main.postDelayed(timeout, RING_MS)
        runCatching {
            volumeBefore = audio.getStreamVolume(AudioManager.STREAM_ALARM)
            audio.setStreamVolume(AudioManager.STREAM_ALARM, audio.getStreamMaxVolume(AudioManager.STREAM_ALARM), 0)
        }
        runCatching { audio.requestAudioFocus(focus) }
        runCatching { track = siren().apply { play() } }.onFailure { android.util.Log.w("DeviceTrack", "ring sound: ${it.message}") }
        runCatching { vibrator?.vibrate(VibrationEffect.createWaveform(longArrayOf(0, 600, 400), 0), alarm) }
        runCatching {
            torch = camera.cameraIdList.firstOrNull { camera.getCameraCharacteristics(it)[CameraCharacteristics.FLASH_INFO_AVAILABLE] == true }
        }
        main.post(blink)
        runCatching { ctx.startActivity(Intent(ctx, RingActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
    }

    fun end(why: String?) {
        if (!on) return
        on = false
        main.removeCallbacks(timeout)
        main.removeCallbacks(blink)
        light(false)
        runCatching { track?.run { stop(); release() } }
        track = null
        runCatching { vibrator?.cancel() }
        runCatching { audio.abandonAudioFocusRequest(focus) }
        volumeBefore?.let { runCatching { audio.setStreamVolume(AudioManager.STREAM_ALARM, it, 0) } }
        volumeBefore = null
        RingActivity.close()
        if (awake.isHeld) awake.release()
        onEnd(why)
    }

    private fun light(on: Boolean) {
        lit = on
        torch?.let { runCatching { camera.setTorchMode(it, on) } }
    }

    /** Six quick high beeps, then a short pause, over and over. Made here, so it never depends on the phone's sounds. */
    private fun siren(): AudioTrack {
        val beep = RATE * 12 / 100
        val sound = ShortArray(RATE) { i ->
            val n = i / beep
            if (n >= 6) 0
            else {
                val edge = minOf(i % beep, beep - i % beep, 200) / 200.0 // no clicks
                (sin(2 * PI * (if (n % 2 == 0) 2300 else 3100) * i / RATE) * edge * Short.MAX_VALUE).toInt().toShort()
            }
        }
        return AudioTrack.Builder()
            .setAudioAttributes(alarm)
            .setAudioFormat(AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT).setSampleRate(RATE).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
            .setTransferMode(AudioTrack.MODE_STATIC)
            .setBufferSizeInBytes(sound.size * 2)
            .build().apply {
                write(sound, 0, sound.size)
                setLoopPoints(0, sound.size, -1)
            }
    }
}
