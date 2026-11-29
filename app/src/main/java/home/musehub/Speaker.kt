package home.musehub

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.media.ToneGenerator
import android.util.Log
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * Plays the agent's voice: 24 kHz mono PCM16 queued by the core and written
 * by one thread, so the core's event loop never blocks on the audio device.
 *
 * Speech arrives in bursts over the network. At the start of each burst a
 * little audio is collected before any is played, so the device does not run
 * dry between the first packets (heard as stutter and crackle).
 */
class Speaker {
    private val queue = LinkedBlockingQueue<ByteArray>()
    private val pending = AtomicInteger(0)
    @Volatile private var running = true
    @Volatile private var flushRequested = false
    @Volatile private var gain = 0.7f
    private var lastWriteAt = 0L
    private var reportedUnderruns = 0
    private var track: AudioTrack? = null
    private var tones: ToneGenerator? = null
    private val thread = Thread({ loop() }, "hub-speaker").apply { isDaemon = true }

    fun start() {
        thread.start()
        tones = try {
            ToneGenerator(AudioManager.STREAM_MUSIC, 70)
        } catch (e: RuntimeException) {
            Log.w(TAG, "no tone generator: $e")
            null
        }
    }

    /** Level of the voice before the tablet's own volume, 30 to 100 percent. */
    fun setGain(percent: Int) {
        gain = percent.coerceIn(30, 100) / 100f
    }

    /** Queue PCM; returns the bytes not yet handed to the device. */
    fun write(pcm: ByteArray): Int {
        if (pcm.isEmpty()) return pending.get()
        if (pending.get() > MAX_PENDING_BYTES) throw IllegalStateException("speaker queue full")
        queue.put(pcm)
        return pending.addAndGet(pcm.size)
    }

    /** Drop everything queued and stop what is playing; returns the bytes dropped. */
    fun flush(): Int {
        var dropped = 0
        while (true) {
            val chunk = queue.poll() ?: break
            dropped += chunk.size
        }
        pending.addAndGet(-dropped)
        flushRequested = true
        return dropped
    }

    fun chime(name: String) {
        val tone = when (name) {
            "wake" -> ToneGenerator.TONE_PROP_BEEP
            "end" -> ToneGenerator.TONE_PROP_ACK
            "timer" -> ToneGenerator.TONE_CDMA_ALERT_CALL_GUARD
            "ask" -> ToneGenerator.TONE_PROP_BEEP2
            else -> ToneGenerator.TONE_PROP_NACK
        }
        try {
            tones?.startTone(tone, if (name == "timer") 1200 else if (name == "ask") 400 else 180)
        } catch (e: RuntimeException) {
            Log.w(TAG, "chime failed: $e")
        }
    }

    fun stop() {
        running = false
        thread.interrupt()
        tones?.release()
        tones = null
    }

    private fun open(): AudioTrack {
        val format = AudioFormat.Builder()
            .setSampleRate(SAMPLE_RATE)
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
            .build()
        val minimum = AudioTrack.getMinBufferSize(
            SAMPLE_RATE, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
        val created = AudioTrack.Builder()
            .setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build())
            .setAudioFormat(format)
            .setBufferSizeInBytes(maxOf(minimum, SAMPLE_RATE))            // 500 ms of headroom
            .setTransferMode(AudioTrack.MODE_STREAM)
            .build()
        created.play()
        return created
    }

    private fun loop() {
        while (running) {
            try {
                if (flushRequested) {
                    flushRequested = false
                    track?.let {
                        it.pause()
                        it.flush()
                        it.play()
                    }
                }
                val chunk = queue.poll(100, TimeUnit.MILLISECONDS) ?: continue
                val out = track ?: open().also { track = it }
                val now = System.currentTimeMillis()
                if (now - lastWriteAt > BURST_GAP_MS) {
                    reportUnderruns(out)
                    // A new burst of speech: collect a little before playing any.
                    val deadline = now + PREBUFFER_WAIT_MS
                    while (running && !flushRequested && pending.get() < PREBUFFER_BYTES
                        && System.currentTimeMillis() < deadline) {
                        Thread.sleep(5)
                    }
                }
                val length = chunk.size and 1.inv()     // whole samples only
                scalePcm16(chunk, length, gain)
                var offset = 0
                while (offset < length && running && !flushRequested) {
                    val wrote = out.write(chunk, offset, length - offset)
                    if (wrote <= 0) {
                        Log.w(TAG, "audio track write failed: $wrote")
                        out.release()
                        track = null
                        reportedUnderruns = 0
                        break
                    }
                    offset += wrote
                }
                lastWriteAt = System.currentTimeMillis()
                pending.addAndGet(-chunk.size)
            } catch (e: InterruptedException) {
                break
            } catch (e: RuntimeException) {
                Log.e(TAG, "speaker error", e)
                track?.release()
                track = null
                reportedUnderruns = 0
            }
        }
        track?.release()
        track = null
    }

    /** `adb logcat -s HubSpeaker` shows whether the device ran dry during the last reply. */
    private fun reportUnderruns(out: AudioTrack) {
        val total = out.underrunCount
        if (total != reportedUnderruns) {
            Log.i(TAG, "speaker ran dry ${total - reportedUnderruns} time(s) in the last burst of speech (1 is normal: the reply ending)")
            reportedUnderruns = total
        }
    }

    companion object {
        private const val TAG = "HubSpeaker"
        const val SAMPLE_RATE = 24000
        private const val MAX_PENDING_BYTES = SAMPLE_RATE * 2 * 2   // two seconds
        private const val BURST_GAP_MS = 300L
        private const val PREBUFFER_BYTES = SAMPLE_RATE * 2 * 120 / 1000      // 120 ms
        private const val PREBUFFER_WAIT_MS = 150L
    }
}
