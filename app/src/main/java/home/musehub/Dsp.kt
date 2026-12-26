package home.musehub

import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin

/**
 * Pure signal and text helpers. Nothing here touches Android, so
 * app/src/test exercises it on a plain JVM.
 */

/** Halves the sample rate (48 kHz to 24 kHz) with a low-pass FIR so speech above 12 kHz cannot alias. */
class Decimator2(tapCount: Int = 47, cutoff: Double = 0.23) {
    private val taps = DoubleArray(tapCount)
    private val history = ShortArray(tapCount - 1)
    private var phase = 0

    init {
        require(tapCount % 2 == 1) { "tap count must be odd" }
        val mid = (tapCount - 1) / 2
        var sum = 0.0
        for (i in 0 until tapCount) {
            val n = i - mid
            val sinc = if (n == 0) 2 * cutoff else sin(2 * PI * cutoff * n) / (PI * n)
            val window = 0.54 - 0.46 * cos(2 * PI * i / (tapCount - 1))
            taps[i] = sinc * window
            sum += taps[i]
        }
        for (i in 0 until tapCount) taps[i] /= sum      // unity gain at DC
    }

    /** Feed [count] input samples; returns the decimated samples. Keeps state between calls. */
    fun process(input: ShortArray, count: Int = input.size): ShortArray {
        val h = history.size
        val work = ShortArray(h + count)
        System.arraycopy(history, 0, work, 0, h)
        System.arraycopy(input, 0, work, h, count)
        // Output one sample for every even position in the whole stream.
        var index = if (phase == 0) 0 else 1
        val out = ShortArray(maxOf(0, (count - index + 1) / 2))
        var produced = 0
        while (index < count) {
            var acc = 0.0
            for (t in taps.indices) acc += taps[t] * work[index + t]
            val rounded = Math.round(acc)
            out[produced++] = rounded.coerceIn(-32768, 32767).toInt().toShort()
            index += 2
        }
        phase = (phase + count) % 2
        System.arraycopy(work, count, history, 0, h)
        return out
    }
}

/**
 * 24 kHz to 16 kHz, so one recorder serves both Muse (24) and the wake word engine (16). Two
 * samples out for every three in, through the same filter Meta's own gadget code uses: 63 taps,
 * low-pass at 7.2 kHz. Keeps state between calls, whatever their size.
 */
class Resampler24To16 {
    private val filters = Array(2) { half ->
        val taps = DoubleArray(TAPS) { k ->
            val offset = k + half * 0.5 - (TAPS - 1) / 2
            val sinc = if (offset == 0.0) 0.6 else sin(PI * 0.6 * offset) / (PI * offset)
            sinc * (0.5 - 0.5 * cos(2 * PI * k / (TAPS - 1)))
        }
        val sum = taps.sum()
        FloatArray(TAPS) { (taps[it] / sum).toFloat() }
    }
    private val history = ShortArray(TAPS - 1)
    private var taken = 0L          // samples in before this call
    private var made = 0L           // samples out before this call

    fun reset() {
        history.fill(0)
        taken = 0
        made = 0
    }

    fun process(input: ShortArray, count: Int = input.size): ShortArray {
        val h = history.size
        val work = ShortArray(h + count)
        System.arraycopy(history, 0, work, 0, h)
        System.arraycopy(input, 0, work, h, count)
        val out = ShortArray(count * 2 / 3 + 1)
        var produced = 0
        while (true) {
            val at = (made * 3 / 2 - taken).toInt()         // the newest sample this one is made from
            if (at >= count) break
            val taps = filters[(made % 2).toInt()]
            var sum = 0f
            for (t in taps.indices) sum += taps[t] * work[h + at - t]
            out[produced++] = Math.round(sum).coerceIn(-32768, 32767).toShort()
            made++
        }
        taken += count
        System.arraycopy(work, count, history, 0, h)
        return out.copyOf(produced)
    }

    private companion object {
        const val TAPS = 63
    }
}

/**
 * The last few seconds of sound, in memory only, so a question can be sent from its first word
 * although the hub learns that it was meant only afterwards. Every sample has a number, counted
 * from when the microphone opened; [end] is the number the next one will get.
 */
class Tail(private val capacity: Int) {
    private val ring = ShortArray(capacity)
    var end = 0L
        private set

    /** The oldest sample still here. */
    val start: Long get() = maxOf(0L, end - capacity)

    fun add(samples: ShortArray) {
        for (sample in samples) ring[(end++ % capacity).toInt()] = sample
    }

    /** [count] samples from number [from] on. All of them must still be here. */
    fun read(from: Long, count: Int): ShortArray {
        require(from >= start && from + count <= end) { "samples $from to ${from + count} are not in $start to $end" }
        return ShortArray(count) { ring[((from + it) % capacity).toInt()] }
    }
}

/** Little-endian PCM16 bytes for [samples]. */
fun pcm16le(samples: ShortArray, count: Int = samples.size): ByteArray {
    val bytes = ByteArray(count * 2)
    for (i in 0 until count) {
        val value = samples[i].toInt()
        bytes[2 * i] = (value and 0xFF).toByte()
        bytes[2 * i + 1] = ((value shr 8) and 0xFF).toByte()
    }
    return bytes
}

/** Scale the first [length] bytes of little-endian PCM16 in place by [level] (0 to 1). */
fun scalePcm16(pcm: ByteArray, length: Int, level: Float) {
    if (level >= 0.999f) return
    var i = 0
    while (i + 1 < length) {
        val sample = (pcm[i].toInt() and 0xFF) or (pcm[i + 1].toInt() shl 8)    // signed 16-bit
        val scaled = (sample * level).toInt()
        pcm[i] = (scaled and 0xFF).toByte()
        pcm[i + 1] = ((scaled shr 8) and 0xFF).toByte()
        i += 2
    }
}

/** Root mean square of the first [count] samples, 0 to 32767: how loud a chunk is. */
fun rmsLevel(samples: ShortArray, count: Int): Int {
    val n = minOf(count, samples.size)
    if (n <= 0) return 0
    var sum = 0.0
    for (i in 0 until n) sum += samples[i].toDouble() * samples[i]
    return kotlin.math.sqrt(sum / n).toInt()
}

/**
 * How loud the room is while nobody is talking to the hub: a television, a
 * dishwasher, other people. Fed one loudness value per 100 ms chunk while the
 * hub listens for its name; [level] is the 90th percentile of the last
 * [window] chunks, leaving out the newest [skipRecent] (those hold the wake
 * phrase itself, which is not background). 0 until there is enough to judge.
 */
class AmbientMeter(private val window: Int = 80, private val skipRecent: Int = 15) {
    private val levels = IntArray(window + skipRecent)
    private var count = 0
    private var next = 0

    @Synchronized
    fun add(level: Int) {
        levels[next] = level
        next = (next + 1) % levels.size
        if (count < levels.size) count++
    }

    @Synchronized
    fun level(): Int {
        val usable = count - skipRecent
        if (usable < 20) return 0
        val oldest = (next - count + levels.size) % levels.size
        val sorted = IntArray(usable) { levels[(oldest + it) % levels.size] }
        sorted.sort()
        return sorted[(usable * 9) / 10]
    }
}

/**
 * How hard the hub is to wake, from the Settings slider (1 strict to 5 eager).
 *
 * [stableResults]: recogniser updates in a row that must hold the phrase.
 * [endedResults]: sightings needed when the utterance ends first.
 * [maxLeadWords]: words allowed before the phrase. [ANYWHERE] from the middle setting up: with
 * a television on, what the hub hears never pauses, so nobody ever "opens a sentence".
 * [minLevel]: the loudest 100 ms of the utterance must reach this RMS, so a
 * television in the next room cannot wake a strict hub. 0 = no loudness test.
 */
data class WakeTuning(val stableResults: Int, val endedResults: Int, val maxLeadWords: Int, val minLevel: Int)

const val ANYWHERE = 1000

fun wakeTuning(level: Int): WakeTuning = when (level.coerceIn(1, 5)) {
    1 -> WakeTuning(stableResults = 5, endedResults = 4, maxLeadWords = 0, minLevel = 900)
    2 -> WakeTuning(stableResults = 4, endedResults = 3, maxLeadWords = 1, minLevel = 450)
    3 -> WakeTuning(stableResults = 3, endedResults = 2, maxLeadWords = ANYWHERE, minLevel = 0)
    4 -> WakeTuning(stableResults = 2, endedResults = 2, maxLeadWords = ANYWHERE, minLevel = 0)
    else -> WakeTuning(stableResults = 2, endedResults = 1, maxLeadWords = ANYWHERE, minLevel = 0)
}

/**
 * When [phrase] ended, in seconds, from the word times in a finished Vosk result:
 * {"result": [{"conf": 1.0, "end": 1.02, "start": 0.63, "word": "hey"}, ...], "text": "..."}.
 * Its last mention when there are several, -1.0 when it is not in there.
 */
fun phraseEnd(json: String, phrase: String): Double {
    val words = wordEnds(json)
    val wanted = WakeMatcher.normalise(phrase)
    if (wanted.isEmpty()) return -1.0
    for (last in words.indices.reversed()) {
        val first = last - wanted.size + 1
        if (first < 0) break
        if (wanted.indices.all { words[first + it].first == wanted[it] }) return words[last].second
    }
    return -1.0
}

/** When the last word of a finished Vosk result that was over by [by] seconds ended, -1.0 when none was. */
fun lastWordEnd(json: String, by: Double): Double = wordEnds(json).map { it.second }.lastOrNull { it <= by } ?: -1.0

private fun wordEnds(json: String): List<Pair<String, Double>> =
    WORD_TIME.findAll(json).map { it.groupValues[2] to it.groupValues[1].toDouble() }.toList()

private val WORD_TIME = Regex("\"end\"\\s*:\\s*([0-9.]+)[^{}]*?\"word\"\\s*:\\s*\"([^\"]*)\"")

/**
 * Decides whether what the recogniser is hearing is a wake phrase.
 *
 * Three things keep ordinary kitchen talk from waking the hub:
 *
 *  1. Decoys. The recogniser only knows the words in its grammar. With just
 *     the wake phrases in it, every sound gets squeezed into the nearest wake
 *     word, so "they bought" comes out as "hey bob". The grammar therefore
 *     also carries a few hundred common words and sound-alikes for speech to
 *     land on instead.
 *  2. Stability. The phrase must still be there [stableResults] recogniser
 *     updates in a row (about 100 ms each). Guesses the recogniser revises a
 *     moment later never wake the hub.
 *  3. Position, on the two strict settings only: at most [maxLeadWords] other
 *     words may come before the phrase in the same utterance.
 *
 * Stateful: feed every result to [observe] and call [reset] whenever the
 * recogniser is reset. [wantsReset] turns true when a long utterance holds no
 * wake phrase, so the caller can start a fresh one.
 */
class WakeMatcher(
    phrases: List<String>,
    private val stableResults: Int = 3,
    private val maxLeadWords: Int = ANYWHERE,
    private val maxIdleWords: Int = 6,
    private val endedResults: Int = 2,
) {
    constructor(phrases: List<String>, tuning: WakeTuning) :
        this(phrases, tuning.stableResults, tuning.maxLeadWords, 6, tuning.endedResults)

    private val phrases: List<List<String>> = phrases
        .map { normalise(it) }
        .filter { it.isNotEmpty() }
        .distinct()
        .sortedByDescending { it.size }       // prefer "hey bob junior" over "hey bob"
    private var candidate: List<String>? = null
    private var seen = 0

    var wantsReset = false
        private set

    /** Updates in a row that had held the phrase when [observe] last returned one. */
    var held = 0
        private set

    val grammar: String
        get() {
            val entries = LinkedHashSet<String>()
            phrases.forEach { entries.add(it.joinToString(" ")) }
            entries.addAll(DECOYS)
            entries.add("[unk]")
            return entries.joinToString(",", "[", "]") { "\"" + it.replace("\"", "") + "\"" }
        }

    fun reset() {
        candidate = null
        seen = 0
        wantsReset = false
    }

    /**
     * [json] is a Vosk result: {"partial" : "..."} while someone is speaking,
     * {"text" : "..."} when the utterance has ended. Returns the wake phrase
     * once it is certain, else null.
     */
    fun observe(json: String): String? {
        val field = FIELD.find(json) ?: return null
        val ended = field.groupValues[1] == "text"
        val words = normalise(field.groupValues[2])
        val found = find(words)
        if (found == null) {
            candidate = null
            seen = 0
            wantsReset = !ended && words.size > maxIdleWords
            return null
        }
        if (found == candidate) seen++ else {
            candidate = found
            seen = 1
        }
        if (seen >= stableResults || (ended && seen >= endedResults)) {
            held = seen
            reset()
            return found.joinToString(" ")
        }
        if (ended) reset()      // the utterance is over; it never became certain
        return null
    }

    /** The last wake phrase in [words], the longest when two end on the same word. */
    private fun find(words: List<String>): List<String>? {
        for (end in words.size downTo 1) {
            for (phrase in phrases) {
                val lead = end - phrase.size
                if (lead in 0..maxLeadWords && words.subList(lead, end) == phrase) return phrase
            }
        }
        return null
    }

    companion object {
        private val FIELD = Regex("\"(partial|text)\"\\s*:\\s*\"([^\"]*)\"")

        fun normalise(text: String): List<String> =
            text.lowercase().split(Regex("\\s+")).filter { it.isNotEmpty() }

        /**
         * Words for ordinary speech to land on. Common English, kitchen talk,
         * and near neighbours of "hey", "bob" and "pepper". Words the model
         * does not know are ignored by the recogniser.
         */
        val DECOYS: List<String> = (
            "the of and a to in is you that it he was for on are as with his they at be this have from or " +
            "one had by but not what all were we when your can said there use an each which she do how " +
            "their if will up other about out many then them these so some her would make like him into " +
            "time has look two more go see no way could people my than first water been call who now " +
            "find long down day did get come made may part over new take only little work know place " +
            "year live me back give most very after thing our just name good man think say great where " +
            "help through much before right too mean old any same tell boy want show also around three " +
            "small set put end does another well large must big even because turn here why ask went " +
            "read need different home us move try kind hand again change off play away house point " +
            "mother answer found still should world high every near add food between own country last " +
            "school father keep never start city light thought head under story saw left don't few " +
            "while might close something seem next hard open begin life always those both paper " +
            "together got group often run important until children side car night walk white began " +
            "took four carry once book hear stop without second later miss idea enough eat face watch " +
            "far really almost let above girl sometimes cut young talk soon list song being leave " +
            "family it's okay yes yeah oh hi hello hay hate say way may pay play today maybe baby " +
            "bobby rob job mob bop pop top stop shop bought brought about above bottle body buddy " +
            "bought bob's robert probably problem peppers pepperoni peter better butter letter " +
            "proper upper supper copper zipper people purple pretty party happy heavy salt sugar " +
            "pass pan pot dinner lunch breakfast kitchen table please thanks thank"
            ).split(" ").distinct()
    }
}
