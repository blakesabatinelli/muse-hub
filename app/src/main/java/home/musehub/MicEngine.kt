package home.musehub

import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.util.Log

/**
 * Owns the microphone. One recorder stays open for as long as the hub listens at all: opening
 * one takes long enough to lose the first words after "hey Bob". What it hears goes one of two
 * ways, chosen by the core:
 *
 *  - "wake": 16 kHz to the wake word engine. Nothing leaves the tablet.
 *  - "call": 40 ms frames of 24 kHz PCM to the core, which sends them to Muse.
 *  - "question": the same, but beginning where the wake phrase ended a moment ago, taken from
 *    the few seconds kept in [Tail]. The end of the name may still be in it; see [nameMs].
 *  - "off": the recorder is closed.
 */
class MicEngine(
    private val wake: WakeWord,
    private val onWake: (String) -> Unit,
    private val onFrame: (ByteArray) -> Unit,
    private val onStatus: (ok: Boolean, detail: String) -> Unit,
) {
    @Volatile private var mode = "off"
    @Volatile private var running = true
    private val thread = Thread({ loop() }, "hub-mic").apply { isDaemon = true }

    fun start() = thread.start()

    fun setMode(next: String) {
        mode = if (next == "wake" || next == "call" || next == "question") next else "off"
    }

    private val ambient = AmbientMeter()

    /** How loud the room was just before the wake phrase; see [AmbientMeter]. */
    fun ambientLevel(): Int = ambient.level()

    /** How much of the start of a "question" may still be the wake phrase itself, in milliseconds. */
    @Volatile var nameMs = 0
        private set

    fun stop() {
        running = false
        thread.interrupt()
    }

    private fun loop() {
        while (running) {
            try {
                if (mode == "off") Thread.sleep(50) else listen()
            } catch (e: InterruptedException) {
                break
            } catch (e: SecurityException) {
                onStatus(false, "Microphone permission is missing.")
                sleepQuietly(3000)
            } catch (e: RuntimeException) {
                Log.e(TAG, "microphone error", e)
                onStatus(false, "The microphone stopped. Retrying.")
                sleepQuietly(2000)
            }
        }
    }

    private fun sleepQuietly(ms: Long) {
        try {
            Thread.sleep(ms)
        } catch (e: InterruptedException) {
            running = false
        }
    }

    // VOICE_RECOGNITION is the plain microphone. Not VOICE_COMMUNICATION: that source puts the
    // tablet in "phone call" audio mode, which routes the speaker through the call path and makes
    // the agent's voice thin and harsh. Calls are half duplex (the mic is ignored while the agent
    // talks), so echo cancellation is not needed.
    private fun open(rate: Int): AudioRecord? =
        open(MediaRecorder.AudioSource.VOICE_RECOGNITION, rate) ?: open(MediaRecorder.AudioSource.MIC, rate)

    private fun open(source: Int, rate: Int): AudioRecord? {
        val minimum = AudioRecord.getMinBufferSize(
            rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        if (minimum <= 0) return null
        val record = AudioRecord(
            source, rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT,
            maxOf(minimum, 2 * rate * BUFFER_S))        // a busy tablet may read late without losing any
        if (record.state != AudioRecord.STATE_INITIALIZED) {
            record.release()
            return null
        }
        return record
    }

    /** Runs until the microphone is switched off, stops, or has gone dead. */
    private fun listen() {
        // 24 kHz directly when the device allows it, else 48 kHz halved.
        var halver: Decimator2? = null
        var record = open(RATE)
        if (record == null) {
            record = open(2 * RATE)
            halver = Decimator2()
        }
        if (record == null) {
            onStatus(false, "The microphone is not available.")
            Thread.sleep(3000)
            return
        }
        try {
            record.startRecording()
            onStatus(true, "")
            val buffer = ShortArray(if (halver == null) FRAME else 2 * FRAME)
            val tail = Tail(KEEP_S * RATE)
            val ear = Ear()
            var hearing = false         // the last frame went to the wake word engine
            var asked = NOWHERE         // where the last wake phrase ended
            var sent = 0L               // the core has every sample before this one
            var dead = 0
            while (fill(record, buffer)) {
                val sound = halver?.process(buffer) ?: buffer
                tail.add(sound)
                val now = mode
                if (now == "wake") {
                    if (!hearing) ear.begin(tail.end - sound.size)
                    hearing = true
                    val ended = ear.hear(sound)
                    if (ended != NOWHERE) asked = ended
                    dead = if (sound.any { it.toInt() != 0 }) 0 else dead + 1
                    if (dead * FRAME >= DEAD_S * RATE) {
                        Log.w(TAG, "nothing but zeros from the microphone; opening it again")
                        return
                    }
                    continue
                }
                if (hearing) {
                    hearing = false
                    sent = if (now == "question" && asked != NOWHERE) maxOf(asked, tail.start) else tail.end - sound.size
                    asked = NOWHERE
                }
                while (tail.end - sent >= FRAME) {
                    onFrame(pcm16le(tail.read(sent, FRAME)))
                    sent += FRAME
                }
            }
        } finally {
            release(record)
        }
    }

    /** Waits until [buffer] is full; false when the microphone was switched off meanwhile. */
    private fun fill(record: AudioRecord, buffer: ShortArray): Boolean {
        var filled = 0
        while (filled < buffer.size) {
            if (!running || mode == "off") return false
            val read = record.read(buffer, filled, buffer.size - filled)
            if (read < 0) throw IllegalStateException("AudioRecord.read returned $read")
            if (read == 0) Thread.sleep(10)
            filled += read
        }
        return running && mode != "off"
    }

    /** The wake word engine's side: 100 ms of 16 kHz at a time, and where in the recording a phrase ended. */
    private inner class Ear {
        private val resampler = Resampler24To16()
        private val chunk = ShortArray(WakeWord.SAMPLE_RATE / 10)
        private var filled = 0
        private var began = 0L          // the sample this stretch of listening began with
        private var fed = 0L            // 16 kHz samples the engine has had since

        fun begin(at: Long) {
            wake.reset()
            resampler.reset()
            filled = 0
            fed = 0
            began = at
        }

        /** The number of the sample where a wake phrase ended, or [NOWHERE]. */
        fun hear(sound: ShortArray): Long {
            var ended = NOWHERE
            for (sample in resampler.process(sound)) {
                chunk[filled++] = sample
                if (filled < chunk.size) continue
                filled = 0
                fed += chunk.size
                ambient.add(rmsLevel(chunk, chunk.size))
                val heard = wake.accept(chunk, chunk.size) ?: continue
                ended = maxOf(began, began + (fed - heard.ago) * RATE / WakeWord.SAMPLE_RATE)
                nameMs = heard.spread * 1000 / WakeWord.SAMPLE_RATE
                onWake(heard.phrase)
            }
            return ended
        }
    }

    private fun release(record: AudioRecord) {
        try {
            if (record.recordingState == AudioRecord.RECORDSTATE_RECORDING) record.stop()
        } catch (e: IllegalStateException) {
            Log.w(TAG, "stop failed: $e")
        }
        record.release()
    }

    companion object {
        private const val TAG = "HubMic"
        private const val RATE = 24000
        private const val FRAME = 960               // 40 ms
        private const val KEEP_S = 8                // sound kept in memory, for a question that began before the hub knew
        private const val BUFFER_S = 2
        private const val DEAD_S = 30
        private const val NOWHERE = -1L
    }
}
