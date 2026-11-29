package home.musehub

import android.content.Context
import android.util.Log
import java.io.File
import java.io.IOException
import org.vosk.Model
import org.vosk.Recognizer

/**
 * On-device wake phrase spotting with Vosk. Audio never leaves the tablet in
 * this mode: the recogniser only knows the wake phrases and "[unk]".
 */
class WakeWord(private val context: Context) {
    private var model: Model? = null
    private var recognizer: Recognizer? = null
    private var matcher = WakeMatcher(emptyList())
    private var phrases: List<String> = emptyList()
    private var tuning = wakeTuning(3)
    private var peak = 0            // loudest chunk of the utterance so far
    private var lastWakeAt = 0L
    private val lock = Any()

    @Volatile var ready = false
        private set
    @Volatile var problem = ""
        private set

    /** Blocking: unpack the model from the APK on first run (a few seconds) and load it. */
    fun load() {
        try {
            val directory = unpackModel()
            synchronized(lock) {
                model = Model(directory.absolutePath)
                rebuild()
            }
        } catch (e: IOException) {
            problem = "Wake word model missing from this build. Tap an agent to talk instead."
            Log.e(TAG, "model load failed", e)
        } catch (e: RuntimeException) {
            problem = "Wake word engine could not start."
            Log.e(TAG, "model load failed", e)
        }
    }

    fun setPhrases(phrases: List<String>) {
        synchronized(lock) {
            this.phrases = phrases
            matcher = WakeMatcher(phrases, tuning)
            rebuild()
        }
    }

    /** 1 (strict) to 5 (eager); see [wakeTuning]. The grammar does not change, so nothing reloads. */
    fun setSensitivity(level: Int) {
        synchronized(lock) {
            tuning = wakeTuning(level)
            matcher = WakeMatcher(phrases, tuning)
            peak = 0
            recognizer?.reset()
        }
        Log.i(TAG, "wake sensitivity $level")
    }

    /** Feed 16 kHz mono audio; returns the wake phrase heard, or null. */
    fun accept(samples: ShortArray, count: Int): String? {
        synchronized(lock) {
            val active = recognizer ?: return null
            peak = maxOf(peak, rmsLevel(samples, count))
            val utteranceEnded = active.acceptWaveForm(samples, count)
            val heard = matcher.observe(if (utteranceEnded) active.result else active.partialResult)
            if (heard == null) {
                if (matcher.wantsReset) {
                    active.reset()
                    matcher.reset()
                    peak = 0
                } else if (utteranceEnded) {
                    peak = 0
                }
                return null
            }
            val loudest = peak
            active.reset()
            matcher.reset()
            peak = 0
            if (loudest < tuning.minLevel) {
                Log.i(TAG, "wake phrase too quiet for this sensitivity ($loudest < ${tuning.minLevel})")
                return null
            }
            val now = System.currentTimeMillis()
            if (now - lastWakeAt < REPEAT_GUARD_MS) return null
            lastWakeAt = now
            Log.i(TAG, "wake phrase: $heard")
            return heard
        }
    }

    /** Forget what was heard so far, for example after a conversation ends. */
    fun reset() {
        synchronized(lock) {
            recognizer?.reset()
            matcher.reset()
            peak = 0
        }
    }

    fun close() {
        synchronized(lock) {
            recognizer?.close()
            recognizer = null
            model?.close()
            model = null
            ready = false
        }
    }

    private fun rebuild() {
        recognizer?.close()
        recognizer = null
        ready = false
        val loaded = model ?: return
        try {
            recognizer = Recognizer(loaded, SAMPLE_RATE.toFloat(), matcher.grammar)
            ready = true
            problem = ""
        } catch (e: IOException) {
            problem = "Wake phrases could not be loaded."
            Log.e(TAG, "recognizer failed", e)
        } catch (e: RuntimeException) {
            problem = "Wake phrases could not be loaded."
            Log.e(TAG, "recognizer failed", e)
        }
    }

    private fun unpackModel(): File {
        val target = File(context.filesDir, "wake-model")
        val marker = File(target, ".unpacked-$MODEL_VERSION")
        if (marker.exists()) return target
        target.deleteRecursively()
        copyAssets(MODEL_ASSET, target)
        if (!File(target, "am").exists() && !File(target, "conf").exists()) {
            throw IOException("asset $MODEL_ASSET is not a Vosk model")
        }
        marker.writeText("ok")
        return target
    }

    private fun copyAssets(path: String, target: File) {
        val children = context.assets.list(path) ?: emptyArray()
        if (children.isEmpty()) {
            target.parentFile?.mkdirs()
            context.assets.open(path).use { input ->
                target.outputStream().use { output -> input.copyTo(output) }
            }
            return
        }
        target.mkdirs()
        for (child in children) copyAssets("$path/$child", File(target, child))
    }

    companion object {
        private const val TAG = "HubWake"
        const val SAMPLE_RATE = 16000
        private const val MODEL_ASSET = "wake-model"
        private const val MODEL_VERSION = "small-en-us-0.15"
        private const val REPEAT_GUARD_MS = 2500L
    }
}
