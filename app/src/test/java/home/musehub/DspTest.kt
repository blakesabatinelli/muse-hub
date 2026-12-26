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

    // 24 to 16 kHz, for the wake word engine: two samples for every three, whatever the chunking.
    val voice = tone(1000.0, 24000, 24000)
    val slower = Resampler24To16().process(voice)
    check(slower.size == 16000) { "expected 16000 samples, got ${slower.size}" }
    check(abs(rms(slower) / rms(voice) - 1.0) < 0.02) { "1 kHz gain ${rms(slower) / rms(voice)}" }
    val late = tone(1000.0, 16000, 16000)           // the same tone, and at most 1.3 ms late
    check((200 until 15900).all { abs(slower[it + 21] - late[it]) < 1700 }) { "the resampled tone is not the tone" }
    val hiss = rms(Resampler24To16().process(tone(10000.0, 24000, 24000))) / rms(tone(10000.0, 24000, 24000))
    check(hiss < 0.01) { "10 kHz would come back as 6 kHz: gain $hiss" }
    val pieceByPiece = Resampler24To16()
    val slow = ArrayList<Short>()
    offset = 0
    val lengths = intArrayOf(960, 1, 2, 959, 1, 1, 480, 7)
    while (offset < voice.size) {
        val size = minOf(lengths[turn++ % lengths.size], voice.size - offset)
        slow.addAll(pieceByPiece.process(voice.copyOfRange(offset, offset + size)).toList())
        offset += size
    }
    check(slow == slower.toList()) { "chunked 24 to 16 differs: ${slow.size} samples" }
    pieceByPiece.reset()
    check(pieceByPiece.process(voice).contentEquals(slower)) { "reset left something behind" }
    check(Resampler24To16().process(ShortArray(2400) { 32767 }).drop(100).all { it > 32700 }) { "full-scale 24 to 16 wrapped" }

    // The last few seconds of sound, by sample number.
    val tail = Tail(10)
    check(tail.start == 0L && tail.end == 0L) { "an empty tail" }
    tail.add(shortArrayOf(0, 1, 2, 3, 4, 5))
    check(tail.read(2, 3).contentEquals(shortArrayOf(2, 3, 4))) { "read ${tail.read(2, 3).toList()}" }
    tail.add(ShortArray(20) { (6 + it).toShort() })                 // more than it can hold
    check(tail.end == 26L && tail.start == 16L) { "holds ${tail.start} to ${tail.end}" }
    check(tail.read(16, 10).contentEquals(ShortArray(10) { (16 + it).toShort() })) { "wrapped ${tail.read(16, 10).toList()}" }
    check(runCatching { tail.read(15, 3) }.isFailure && runCatching { tail.read(24, 3) }.isFailure) { "read what is not there" }

    // When the phrase ended, from the word times of a finished result.
    val timed = """{
      "result" : [{ "conf" : 1.0, "end" : 1.2, "start" : 0.9, "word" : "the" }, { "conf" : 0.9, "end" : 1.41, "start" : 1.2, "word" : "hey" },
        { "conf" : 1.0, "end" : 1.80, "start" : 1.41, "word" : "bob" }, { "conf" : 1.0, "end" : 2.1, "start" : 1.8, "word" : "what" }],
      "text" : "the hey bob what"
    }"""
    check(phraseEnd(timed, "hey bob") == 1.8 && phraseEnd(timed, "hey pepper") == -1.0) { "end ${phraseEnd(timed, "hey bob")}" }
    check(phraseEnd("{\"text\" : \"hey bob\"}", "hey bob") == -1.0 && phraseEnd("", "hey bob") == -1.0) { "an end out of nowhere" }
    check(phraseEnd(timed, "") == -1.0) { "an empty phrase ended" }
    check(lastWordEnd(timed, 1.9) == 1.8 && lastWordEnd(timed, 9.0) == 2.1 && lastWordEnd(timed, 0.5) == -1.0) { "last word ${lastWordEnd(timed, 1.9)}" }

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
    check(m1.held == 3) { "held for ${m1.held}" }
    check(m1.observe(partial("hey bob what is")) == null) { "matcher did not reset after waking" }

    // A guess the recogniser takes back never wakes: "they bought..." flickers through "hey bob".
    check(heard(fresh(), partial("hey"), partial("hey bob"), partial("they bought"), partial("they bought the"),
                ended("they bought the paper")) == null) { "a revised guess woke the hub" }
    check(heard(fresh(), partial("hey bob"), partial("hey bobby"), partial("hey bob"), partial("hey bobby said"))
          == null) { "an unstable guess woke the hub" }

    // The name counts anywhere in what was heard: with a television on, nobody ever opens a sentence.
    check(heard(fresh(), partial("i told him hey bob"), partial("i told him hey bob"), partial("i told him hey bob is"))
          == "hey bob") { "the name was missed because something else was said first" }
    check(heard(fresh(), partial("pass the pepper"), partial("pass the pepper please"), partial("pass the pepper please"),
                ended("pass the pepper please")) == null) { "pass the pepper woke the hub" }
    check(heard(fresh(), partial("[unk] hey pepper"), partial("[unk] hey pepper"), partial("[unk] hey pepper set"))
          == "hey pepper") { "one leading word should be allowed" }
    check(heard(fresh(), partial("hey bob [unk] hey pepper"), partial("hey bob [unk] hey pepper"), partial("hey bob [unk] hey pepper"))
          == "hey pepper") { "the last name should win" }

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

    // Wake sensitivity: from the middle up the name counts anywhere, the two strict levels want it first.
    check(wakeTuning(3) == WakeTuning(3, 2, ANYWHERE, 0)) { "level 3 changed: ${wakeTuning(3)}" }
    check(wakeTuning(1).maxLeadWords == 0 && wakeTuning(2).maxLeadWords == 1) { "strict levels" }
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
    check(heard(tuned(2), *Array(6) { partial("i told him hey bob") }) == null) { "level 2 woke mid-sentence" }
    check(heard(tuned(2), *Array(4) { partial("okay hey bob") }) == "hey bob") { "level 2 refused one word in front" }
    // Eager: two sightings wake, and a lone end-of-utterance result counts.
    check(heard(tuned(5), partial("hey bob"), partial("hey bob")) == "hey bob") { "eager needed more than two" }
    check(heard(tuned(5), partial("oh okay hey pepper"), partial("oh okay hey pepper")) == "hey pepper") { "eager refused lead words" }
    check(heard(tuned(5), ended("hey pepper")) == "hey pepper") { "eager ignored a final result" }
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
