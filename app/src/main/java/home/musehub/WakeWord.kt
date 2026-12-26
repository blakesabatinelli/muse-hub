package home.musehub

import android.content.Context
import android.util.Log
import java.io.File
import java.io.IOException
import org.vosk.Model
import org.vosk.Recognizer

/**
 * A wake phrase, in samples at [WakeWord.SAMPLE_RATE]: whatever was said after it began at the
 * earliest [ago] samples ago, and at most the first [spread] of those are still the phrase itself.
 */
class Heard(val phrase: String, val ago: Int, val spread: Int)

/**
 * On-device wake phrase spotting with Vosk. Audio never leaves the tablet in
 * this mode: the recogniser only knows the wake phrases, a list of ordinary
 * words for everything else to land on, and "[unk]".
 */
class WakeWord(private val context: Context) {
    private var model: Model? = null
    private var recognizer: Recognizer? = null
    private var matcher = WakeMatcher(emptyList())
    private var phrases: List<String> = emptyList()
    private var tuning = wakeTuning(3)
    private var peak = 0            // loudest chunk of the utterance so far
    private var fed = 0L            // samples given to this recogniser; its word times count from the first one
    private var quietUntil = 0L     // no second wake before this many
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

    /** Feed 16 kHz mono audio, 100 ms at a time; returns the wake phrase heard, or null. */
    fun accept(samples: ShortArray, count: Int): Heard? {
        synchronized(lock) {
            val active = recognizer ?: return null
            peak = maxOf(peak, rmsLevel(samples, count))
            fed += count
            val utteranceEnded = active.acceptWaveForm(samples, count)
            val report = if (utteranceEnded) active.result else active.partialResult
            val heard = matcher.observe(report)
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
            // Word times only come with a finished result. Asking for one ends the utterance, and we are done with it.
            val place = place(heard, if (utteranceEnded) report else active.result, count)
            active.reset()
            matcher.reset()
            peak = 0
            if (loudest < tuning.minLevel) {
                Log.i(TAG, "wake phrase too quiet for this sensitivity ($loudest < ${tuning.minLevel})")
                return null
            }
            if (fed < quietUntil) return null
            quietUntil = fed + REPEAT_GUARD
            Log.i(TAG, "wake phrase: $heard, over ${(place.ago - place.spread) * 1000L / SAMPLE_RATE} to ${place.ago * 1000L / SAMPLE_RATE} ms ago")
            return place
        }
    }

    /**
     * Where [phrase] ended, erring on the early side: a bit of the name in front of a question
     * does no harm, a missing first word does.
     */
    private fun place(phrase: String, result: String, count: Int): Heard {
        val sighted = fed - (matcher.held - 1L) * count     // the update that first showed the phrase
        val exact = phraseEnd(result, phrase)
        if (exact >= 0) {
            val from = (exact * SAMPLE_RATE).toLong() - EARLY
            return Heard(phrase, (fed - from).coerceIn(0L, LONGEST).toInt(), EARLY + LATE)
        }
        // A finished result may settle on other words for the same sounds ("paper" for "hey
        // pepper"). Then only the first sighting is certain, and those words say roughly where.
        val from = sighted - LAG
        val end = (lastWordEnd(result, sighted.toDouble() / SAMPLE_RATE) * SAMPLE_RATE).toLong()
        val spread = (end + 2 * LATE - from).coerceIn((EARLY + LATE).toLong(), LAG + 2L * LATE)
        return Heard(phrase, (fed - from).coerceIn(0L, LONGEST).toInt(), spread.toInt())
    }

    /** Forget what was heard so far, for example after a conversation ends. */
    fun reset() {
        synchronized(lock) {
            recognizer?.reset()
            matcher.reset()
            peak = 0
            quietUntil = 0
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
        fed = 0
        quietUntil = 0
        val loaded = model ?: return
        try {
            recognizer = Recognizer(loaded, SAMPLE_RATE.toFloat(), matcher.grammar).also { it.setWords(true) }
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
        private const val REPEAT_GUARD = SAMPLE_RATE * 5L / 2
        private const val EARLY = SAMPLE_RATE * 14 / 100        // word times came out up to 120 ms late in tests,
        private const val LATE = SAMPLE_RATE * 15 / 100         // and about this much early
        private const val LAG = SAMPLE_RATE / 2                 // a phrase is in sight at most this long after it was said
        private const val LONGEST = SAMPLE_RATE * 5L
    }
}
