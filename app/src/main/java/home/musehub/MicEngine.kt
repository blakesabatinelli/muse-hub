package home.musehub

import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.audiofx.NoiseSuppressor
import android.util.Log

/**
 * Owns the microphone. One thread, three modes:
 *  - "wake": 16 kHz to the wake word engine, nothing leaves the device;
 *  - "call": 40 ms frames of 24 kHz PCM to the core, which sends them to Muse;
 *  - "off".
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
        mode = if (next == "wake" || next == "call") next else "off"
    }

    private val ambient = AmbientMeter()

    /** How loud the room was just before the wake phrase; see [AmbientMeter]. */
    fun ambientLevel(): Int = ambient.level()

    fun stop() {
        running = false
        thread.interrupt()
    }

    private fun loop() {
        while (running) {
            try {
                when (mode) {
                    "wake" -> listenForWake()
                    "call" -> streamCall()
                    else -> Thread.sleep(50)
                }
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

    private fun open(source: Int, rate: Int): AudioRecord? {
        val minimum = AudioRecord.getMinBufferSize(
            rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        if (minimum <= 0) return null
        val record = AudioRecord(
            source, rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT,
            maxOf(minimum, rate / 2))            // at least 250 ms of buffer
        if (record.state != AudioRecord.STATE_INITIALIZED) {
            record.release()
            return null
        }
        return record
    }

    private fun listenForWake() {
        val record = open(MediaRecorder.AudioSource.VOICE_RECOGNITION, WakeWord.SAMPLE_RATE)
            ?: open(MediaRecorder.AudioSource.MIC, WakeWord.SAMPLE_RATE)
        if (record == null) {
            onStatus(false, "The microphone is not available.")
            Thread.sleep(3000)
            return
        }
        try {
            record.startRecording()
            wake.reset()
            onStatus(true, "")
            val buffer = ShortArray(WakeWord.SAMPLE_RATE / 10)       // 100 ms
            while (running && mode == "wake") {
                val read = record.read(buffer, 0, buffer.size)
                if (read < 0) throw IllegalStateException("AudioRecord.read returned $read")
                if (read == 0) continue
                ambient.add(rmsLevel(buffer, read))
                val heard = wake.accept(buffer, read)
                if (heard != null) onWake(heard)
            }
        } finally {
            release(record)
        }
    }

    private fun streamCall() {
        // 24 kHz directly when the device allows it, else 48 kHz halved.
        //
        // Not VOICE_COMMUNICATION: that source puts the tablet in "phone call"
        // audio mode, which routes the speaker through the call path and makes
        // the agent's voice thin and harsh. Calls are half duplex (the mic is
        // ignored while the agent talks), so echo cancellation is not needed.
        var decimator: Decimator2? = null
        var record = open(MediaRecorder.AudioSource.VOICE_RECOGNITION, CALL_RATE)
            ?: open(MediaRecorder.AudioSource.MIC, CALL_RATE)
        if (record == null) {
            record = open(MediaRecorder.AudioSource.VOICE_RECOGNITION, CALL_RATE * 2)
                ?: open(MediaRecorder.AudioSource.MIC, CALL_RATE * 2)
            decimator = Decimator2()
        }
        if (record == null) {
            onStatus(false, "The microphone is not available.")
            Thread.sleep(1000)
            return
        }
        var noise: NoiseSuppressor? = null
        try {
            if (NoiseSuppressor.isAvailable()) {
                noise = NoiseSuppressor.create(record.audioSessionId)?.also { it.setEnabled(true) }
            }
            record.startRecording()
            onStatus(true, "")
            val frame = ShortArray(if (decimator == null) FRAME_SAMPLES else FRAME_SAMPLES * 2)
            while (running && mode == "call") {
                var filled = 0
                while (filled < frame.size && running && mode == "call") {
                    val read = record.read(frame, filled, frame.size - filled)
                    if (read < 0) throw IllegalStateException("AudioRecord.read returned $read")
                    filled += read
                }
                if (filled < frame.size) break
                val samples = decimator?.process(frame) ?: frame
                onFrame(pcm16le(samples))
            }
        } finally {
            noise?.release()
            release(record)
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
        private const val CALL_RATE = 24000
        private const val FRAME_SAMPLES = 960       // 40 ms at 24 kHz
    }
}
