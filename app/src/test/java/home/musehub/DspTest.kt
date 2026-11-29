package home.musehub

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Plain-JVM checks for Dsp.kt. Runs two ways: `./gradlew test` (JUnit calls
 * [DspTest.all]) or directly with kotlinc, through [main].
 */
class DspTest {
    @org.junit.Test
    fun all() = runAll()
}

fun main() = runAll()

private fun check(condition: Boolean, message: () -> String) {
    if (!condition) throw AssertionError(message())
}

private fun tone(hz: Double, rate: Int, samples: Int, amplitude: Double = 10000.0) =
    ShortArray(samples) { (amplitude * sin(2 * PI * hz * it / rate)).toInt().toShort() }

private fun rms(samples: ShortArray, skip: Int = 100): Double {
    var sum = 0.0
    for (i in skip until samples.size) sum += samples[i].toDouble() * samples[i]
    return sqrt(sum / (samples.size - skip))
}

fun runAll() {
    // Half the samples come out, whatever the chunking.
    val speech = tone(1000.0, 48000, 48000)
    val whole = Decimator2().process(speech)
    check(whole.size == 24000) { "expected 24000 samples, got ${whole.size}" }

    // A 1 kHz voice-band tone passes at its original level.
    val passGain = rms(whole) / rms(speech)
    check(abs(passGain - 1.0) < 0.02) { "1 kHz gain $passGain" }

    // 20 kHz would alias to 4 kHz at 24 kHz; it must be at least 40 dB down.
    val stopGain = rms(Decimator2().process(tone(20000.0, 48000, 48000))) / rms(tone(20000.0, 48000, 48000))
    check(stopGain < 0.01) { "20 kHz gain $stopGain" }

    // DC gain is one and full-scale input does not wrap around.
    val loud = Decimator2().process(ShortArray(4000) { 32767 })
    check(loud.drop(100).all { it > 32700 }) { "full-scale DC wrapped: ${loud.drop(100).minOrNull()}" }

    // Streaming in odd-sized chunks equals processing in one go.
    val chunked = Decimator2()
    val pieces = ArrayList<Short>()
    var offset = 0
    val sizes = intArrayOf(1920, 1, 3, 1919, 777, 2, 5000)
    var turn = 0
    while (offset < speech.size) {
        val size = minOf(sizes[turn++ % sizes.size], speech.size - offset)
        pieces.addAll(chunked.process(speech.copyOfRange(offset, offset + size)).toList())
        offset += size
    }
    check(pieces.size == whole.size) { "chunked size ${pieces.size} != ${whole.size}" }
    check(pieces.indices.all { pieces[it] == whole[it] }) { "chunked output differs from one-shot output" }

    // One 40 ms capture frame at 48 kHz becomes exactly the 960 samples Muse wants.
    check(Decimator2().process(ShortArray(1920)).size == 960) { "40 ms frame is not 960 samples" }

    // PCM bytes are little-endian and signed values survive.
    val bytes = pcm16le(shortArrayOf(1, -2, 0x1234, Short.MIN_VALUE))
    val expected = byteArrayOf(1, 0, 0xFE.toByte(), 0xFF.toByte(), 0x34, 0x12, 0, 0x80.toByte())
    check(bytes.contentEquals(expected)) { "pcm16le wrong: ${bytes.toList()}" }

    // Voice level: scaling is linear, signed, and leaves a trailing odd byte alone.
    val loudPcm = pcm16le(shortArrayOf(1000, -1000, 32767, -32768, 3))
    scalePcm16(loudPcm, loudPcm.size, 0.5f)
    check(loudPcm.contentEquals(pcm16le(shortArrayOf(500, -500, 16383, -16384, 1)))) { "gain wrong: ${loudPcm.toList()}" }
    val untouched = pcm16le(shortArrayOf(1234, -4321))
    scalePcm16(untouched, untouched.size, 1.0f)
    check(untouched.contentEquals(pcm16le(shortArrayOf(1234, -4321)))) { "unity gain changed samples" }
    val odd = byteArrayOf(0x10, 0x27, 0x55)            // 10000, then a stray byte
    scalePcm16(odd, 2, 0.5f)
    check(odd.contentEquals(byteArrayOf(0x88.toByte(), 0x13, 0x55))) { "odd tail touched: ${odd.toList()}" }

    // Wake matching. Helpers: what the recogniser reports while speaking and at the end.
    fun partial(text: String) = "{\n  \"partial\" : \"$text\"\n}"
    fun ended(text: String) = "{\"text\": \"$text\"}"
    fun heard(matcher: WakeMatcher, vararg results: String): String? {
        var wake: String? = null
        for (result in results) wake = matcher.observe(result) ?: wake
        return wake
    }
    fun fresh() = WakeMatcher(listOf("Hey Bob", "hey pepper", "  ", "hey bob"))

    // The grammar carries the phrases, decoys for ordinary speech, and [unk].
    val grammar = fresh().grammar
    check(grammar.startsWith("[\"hey bob\",\"hey pepper\",\"the\",")) { "grammar start: ${grammar.take(60)}" }
    check(grammar.endsWith(",\"[unk]\"]")) { "grammar end: ${grammar.takeLast(30)}" }
    for (decoy in listOf("bought", "paper", "better", "they", "pass", "salt")) {
        check(grammar.contains("\"$decoy\"")) { "decoy $decoy missing" }
    }
    check(Regex("\"hey bob\"").findAll(grammar).count() == 1) { "duplicate phrase in grammar" }
    check(WakeMatcher.DECOYS.size == WakeMatcher.DECOYS.distinct().size && WakeMatcher.DECOYS.size > 250) { "decoy list" }

    // "Hey Bob, what's for dinner": wakes once the phrase has held for three updates.
    val m1 = fresh()
    check(m1.observe(partial("hey")) == null) { "half a phrase woke the hub" }
    check(m1.observe(partial("hey bob")) == null) { "woke on the first sighting" }
    check(m1.observe(partial("hey bob")) == null) { "woke on the second sighting" }
    check(m1.observe(partial("hey bob what")) == "hey bob") { "stable phrase did not wake" }
    check(m1.observe(partial("hey bob what is")) == null) { "matcher did not reset after waking" }

    // A guess the recogniser takes back never wakes: "they bought..." flickers through "hey bob".
    check(heard(fresh(), partial("hey"), partial("hey bob"), partial("they bought"), partial("they bought the"),
                ended("they bought the paper")) == null) { "a revised guess woke the hub" }
    check(heard(fresh(), partial("hey bob"), partial("hey bobby"), partial("hey bob"), partial("hey bobby said"))
          == null) { "an unstable guess woke the hub" }

    // Mid-sentence mentions do not wake; one stray word in front (a cough, "[unk]", "okay") is allowed.
    check(heard(fresh(), partial("i told him hey bob"), partial("i told him hey bob"), partial("i told him hey bob is"),
                ended("i told him hey bob is silly")) == null) { "a mid-sentence mention woke the hub" }
    check(heard(fresh(), partial("pass the pepper"), partial("pass the pepper please"), partial("pass the pepper please"),
                ended("pass the pepper please")) == null) { "pass the pepper woke the hub" }
    check(heard(fresh(), partial("[unk] hey pepper"), partial("[unk] hey pepper"), partial("[unk] hey pepper set"))
          == "hey pepper") { "one leading word should be allowed" }
    check(heard(fresh(), partial("[unk] the hey pepper"), partial("[unk] the hey pepper"), partial("[unk] the hey pepper"))
          == null) { "two leading words should block" }

    // Said alone, then silence: the utterance ends after two sightings and still wakes.
    check(heard(fresh(), partial("hey pepper"), ended("hey pepper")) == "hey pepper") { "phrase then silence did not wake" }
    check(heard(fresh(), ended("hey pepper")) == null) { "a single end-of-utterance guess woke the hub" }

    // Long background speech asks for a fresh utterance, so a later wake phrase can open one.
    val m2 = fresh()
    check(m2.observe(partial("the people on the news said that")) == null && m2.wantsReset) { "long idle speech should ask for a reset" }
    m2.reset()
    check(!m2.wantsReset) { "reset did not clear wantsReset" }
    check(m2.observe(partial("the news")) == null && !m2.wantsReset) { "short idle speech should not reset" }
    val m3 = fresh()
    m3.observe(partial("hey bob")); m3.observe(partial("hey bob [unk] the of and a to in"))
    check(!m3.wantsReset) { "a pending wake phrase must not be reset away" }

    // Garbage in, nothing out. Longest phrase wins.
    check(heard(fresh(), "not json", partial(""), partial("[unk]"), ended("")) == null) { "garbage woke the hub" }
    val nested = WakeMatcher(listOf("bob", "hey bob"), stableResults = 1)
    check(nested.observe(partial("hey bob")) == "hey bob") { "longest phrase should win" }
    check(nested.observe(partial("bob")) == "bob") { "short phrase should still match" }
    println("DspTest: all checks passed")

    // Wake sensitivity: level 3 is the behaviour before the slider existed.
    check(wakeTuning(3) == WakeTuning(3, 2, 1, 0)) { "level 3 changed: ${wakeTuning(3)}" }
    check(wakeTuning(0) == wakeTuning(1) && wakeTuning(9) == wakeTuning(5)) { "levels are not clamped" }
    for (level in 1..4) {
        val a = wakeTuning(level)
        val b = wakeTuning(level + 1)
        check(a.stableResults >= b.stableResults && a.endedResults >= b.endedResults &&
            a.maxLeadWords <= b.maxLeadWords && a.minLevel >= b.minLevel) { "level $level is not stricter than ${level + 1}" }
    }
    check(wakeTuning(1) != wakeTuning(2) && wakeTuning(2) != wakeTuning(3) && wakeTuning(3) != wakeTuning(4) &&
        wakeTuning(4) != wakeTuning(5)) { "two levels are the same" }
    fun tuned(level: Int) = WakeMatcher(listOf("hey bob", "hey pepper"), wakeTuning(level))
    // Strict: three sightings are not enough, five are; a stray word in front never wakes.
    check(heard(tuned(1), partial("hey bob"), partial("hey bob"), partial("hey bob"), partial("hey bob what")) == null) { "strict woke after four" }
    check(heard(tuned(1), partial("hey bob"), partial("hey bob"), partial("hey bob"), partial("hey bob"), partial("hey bob what")) == "hey bob") { "strict never woke" }
    check(heard(tuned(1), *Array(6) { partial("[unk] hey bob") }) == null) { "strict woke with a lead word" }
    check(heard(tuned(1), partial("hey bob"), partial("hey bob"), ended("hey bob")) == null) { "strict woke on a short utterance" }
    // Eager: two sightings wake, two stray words are allowed, and a lone end-of-utterance result counts.
    check(heard(tuned(5), partial("hey bob"), partial("hey bob")) == "hey bob") { "eager needed more than two" }
    check(heard(tuned(5), partial("oh okay hey pepper"), partial("oh okay hey pepper")) == "hey pepper") { "eager refused two lead words" }
    check(heard(tuned(5), ended("hey pepper")) == "hey pepper") { "eager ignored a final result" }
    check(heard(tuned(5), partial("i told him that hey bob"), partial("i told him that hey bob")) == null) { "eager woke mid-sentence" }
    // The default constructor and level 3 agree.
    check(heard(tuned(3), partial("hey bob"), partial("hey bob")) == null &&
        heard(tuned(3), partial("hey bob"), partial("hey bob"), partial("hey bob")) == "hey bob") { "level 3 differs from the default" }

    // Loudness: silence is 0, full scale is full scale, a 1000-amplitude tone is about 707.
    check(rmsLevel(ShortArray(1600), 1600) == 0) { "silence is not zero" }
    check(rmsLevel(ShortArray(1600) { 32767 }, 1600) == 32767) { "full scale level" }
    check(abs(rmsLevel(tone(440.0, 16000, 1600, 1000.0), 1600) - 707) < 8) { "tone level ${rmsLevel(tone(440.0, 16000, 1600, 1000.0), 1600)}" }
    check(rmsLevel(ShortArray(4), 0) == 0 && rmsLevel(ShortArray(4) { 100 }, 99) == 100) { "count handling" }

    // Ambient level: nothing to say at first; then the loud end of the room, without the wake phrase.
    val meter = AmbientMeter()
    repeat(30) { meter.add(100) }
    check(meter.level() == 0) { "judged the room too early: ${meter.level()}" }
    repeat(60) { meter.add(if (it % 5 == 0) 900 else 400) }       // a television: mostly 400, bursts of 900
    check(meter.level() == 900) { "tv level ${meter.level()}" }
    repeat(15) { meter.add(6000) }                                  // "hey bob", close to the tablet
    check(meter.level() == 900) { "the wake phrase counted as background: ${meter.level()}" }
    repeat(200) { meter.add(60) }                                   // the television goes off
    check(meter.level() == 60) { "old noise was not forgotten: ${meter.level()}" }
}
