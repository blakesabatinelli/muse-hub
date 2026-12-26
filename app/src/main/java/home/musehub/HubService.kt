package home.musehub

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.speech.tts.TextToSpeech
import android.util.Log
import com.chaquo.python.PyObject
import com.chaquo.python.Python
import com.chaquo.python.android.AndroidPlatform
import java.io.File
import java.util.TimeZone
import org.json.JSONObject

/**
 * Keeps the hub alive: the Python core, the microphone, the speaker and
 * Bluetooth pairing all belong to this foreground service, so they survive
 * the screen being recreated.
 */
class HubService : Service() {
    private val speaker = Speaker()
    private lateinit var wake: WakeWord
    private lateinit var mic: MicEngine
    private lateinit var ble: BlePeripheral
    private lateinit var music: MusicControl
    @Volatile private var api: PyObject? = null
    @Volatile private var loader: PyObject? = null      // hubboot: picks which code runs and keeps it updated
    @Volatile private var micOk = false
    @Volatile private var micDetail = "Starting the microphone"
    private var tts: TextToSpeech? = null
    @Volatile private var ttsReady = false
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        startInForeground()
        holdLocks()

        wake = WakeWord(applicationContext)
        ble = BlePeripheral(
            applicationContext,
            onWrite = { packet -> call("ble_write", packet) },
            onEvent = { name, detail -> call("ble_event", name, detail) },
        )
        mic = MicEngine(
            wake,
            onWake = { phrase -> call("on_wake", phrase) },
            onFrame = { pcm -> call("push_mic", pcm) },
            onStatus = { ok, detail ->
                micOk = ok
                micDetail = detail
                reportMic()
            },
        )
        music = MusicControl(applicationContext) { json -> call("music_state", json) }
        tts = TextToSpeech(applicationContext) { status -> ttsReady = status == TextToSpeech.SUCCESS }

        Thread({ boot() }, "hub-boot").start()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int = START_STICKY

    private fun boot() {
        try {
            speaker.start()
            if (!Python.isStarted()) Python.start(AndroidPlatform(applicationContext))
            // The loader decides whether the hub's logic comes from the app or from the newest good
            // commit, and falls back by itself. hubcore must not be touched before it has run.
            val boot = Python.getInstance().getModule("hubboot")
            val importDir = File(getExternalFilesDir(null) ?: filesDir, "import")
            val bridge = NativeBridge(speaker, mic, wake, ble, music, HubCamera(applicationContext),
                ::say, { ttsReady }, ::reportMic, ::relaunch)
            val problem = boot.callAttr(
                "start", filesDir.absolutePath, importDir.absolutePath, TimeZone.getDefault().id, bridge,
            ).toString()
            loader = boot
            if (problem.isNotEmpty()) {
                fatal(problem)
                return
            }
            val module = Python.getInstance().getModule("hubcore.api")
            Log.i(TAG, "hub logic loaded from " + (module["__file__"]?.toString() ?: "?"))
            api = module
            HubBus.uiReady = {
                try {
                    boot.callAttr("ui_ready")
                } catch (e: RuntimeException) {
                    Log.w(TAG, "ui_ready failed: $e")
                }
            }
            val root = boot.callAttr("ui_root").toString()
            Log.i(TAG, "screens come from " + if (root.isEmpty()) "the app" else root)
            HubBus.uiRoot = root
            if (HubBus.loadedRoot == root) HubBus.uiReady?.invoke() else HubBus.showUi?.invoke(root)
            HubBus.toCore = { json -> call("command", json) }
            mic.start()
            music.start()
            reportMic()
            // Slow the first time: unpacks the model from the APK. The phrases the
            // core already sent are applied as soon as the model is in.
            wake.load()
            reportMic()
        } catch (e: Throwable) {
            Log.e(TAG, "boot failed", e)
            fatal("The hub could not start: ${e.javaClass.simpleName}. See adb logcat.")
        }
    }

    /** Start the app again in a moment, then end this process, so new logic loads into a clean Python. */
    private fun relaunch() {
        Log.i(TAG, "restarting to load new hub logic")
        try {
            val intent = Intent(applicationContext, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
            val pending = PendingIntent.getActivity(
                applicationContext, 9, intent, PendingIntent.FLAG_CANCEL_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            (getSystemService(Context.ALARM_SERVICE) as AlarmManager)
                .set(AlarmManager.RTC, System.currentTimeMillis() + 800, pending)
        } catch (e: RuntimeException) {
            Log.w(TAG, "could not schedule the restart: $e")        // the service is sticky: Android brings it back
        }
        Thread({
            try {
                loader?.callAttr("stop")
            } catch (e: RuntimeException) {
                Log.w(TAG, "stop before restart failed: $e")
            }
            android.os.Process.killProcess(android.os.Process.myPid())
        }, "hub-restart").start()
    }

    private fun fatal(message: String) {
        HubBus.fatal = message
        HubBus.publish(JSONObject().put("type", "toast").put("level", "error").put("text", message).toString())
    }

    /** Call into the Python core; safe from any thread, a no-op until it is up. */
    private fun call(name: String, vararg args: Any?) {
        val module = api ?: return
        try {
            module.callAttr(name, *args)
        } catch (e: RuntimeException) {
            Log.e(TAG, "core call $name failed", e)
        }
    }

    private fun reportMic() {
        val wakeReady = wake.ready
        val detail = when {
            !micOk -> micDetail
            !wakeReady -> wake.problem.ifEmpty { "Loading the wake word model" }
            else -> ""
        }
        call("mic_status", micOk, wakeReady, detail)
    }

    private fun say(text: String) {
        if (ttsReady) {
            tts?.speak(text, TextToSpeech.QUEUE_ADD, null, "hub-" + System.nanoTime())
        } else {
            Log.i(TAG, "no text-to-speech engine on this tablet; announcement shown as a card only")
        }
    }

    private fun startInForeground() {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL, "Muse Hub", NotificationManager.IMPORTANCE_LOW))
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val notification: Notification = Notification.Builder(this, CHANNEL)
            .setContentTitle("Muse Hub is listening for its wake phrases")
            .setSmallIcon(R.drawable.ic_hub)
            .setContentIntent(open)
            .setOngoing(true)
            .build()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun holdLocks() {
        val power = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "musehub:core").apply {
            setReferenceCounted(false)
            acquire()
        }
        val wifi = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager?
        @Suppress("DEPRECATION")
        wifiLock = wifi?.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "musehub:wifi")?.apply {
            setReferenceCounted(false)
            acquire()
        }
    }

    override fun onDestroy() {
        HubBus.toCore = null
        HubBus.uiReady = null
        val module = loader
        api = null
        loader = null
        mic.stop()
        try {
            module?.callAttr("stop")        // the loader stops the logic it started
        } catch (e: RuntimeException) {
            Log.w(TAG, "core stop failed: $e")
        }
        ble.close()
        speaker.stop()
        wake.close()
        tts?.shutdown()
        wakeLock?.release()
        wifiLock?.release()
        super.onDestroy()
    }

    companion object {
        private const val TAG = "HubService"
        private const val CHANNEL = "hub"
        private const val NOTIFICATION_ID = 1
    }
}
