package home.musehub

import android.util.Log
import org.json.JSONArray
import org.json.JSONException

/**
 * The object handed to the Python core as `native` (docs/PROTOCOL.md).
 * Python calls these methods from its own threads, so each one only hands
 * work to the component that owns the hardware.
 */
class NativeBridge(
    private val speaker: Speaker,
    private val mic: MicEngine,
    private val wake: WakeWord,
    private val ble: BlePeripheral,
    private val player: MusicControl,
    private val camera: HubCamera,
    private val speak: (String) -> Unit,
    private val canSpeak: () -> Boolean,
    private val onWakeState: () -> Unit,
    private val restart: () -> Unit,
) {
    /** Live updates: the screens changed. Load them from [root], "" meaning the ones inside the app. */
    fun liveReloadUi(root: String) {
        HubBus.uiRoot = root
        HubBus.showUi?.invoke(root)
    }

    /** Live updates: the hub's logic changed. Only a fresh process runs new Python cleanly. */
    fun liveRestart() = restart()

    fun emit(json: String) = HubBus.publish(json)

    fun micMode(mode: String) = mic.setMode(mode)

    fun wakePhrases(json: String) {
        val phrases = ArrayList<String>()
        try {
            val array = JSONArray(json)
            for (i in 0 until array.length()) phrases.add(array.getString(i))
        } catch (e: JSONException) {
            Log.w(TAG, "bad wake phrase list")
        }
        wake.setPhrases(phrases)
        onWakeState()
    }

    fun speakerWrite(pcm: ByteArray): Int = speaker.write(pcm)

    fun speakerFlush(): Int = speaker.flush()

    fun speakerGain(percent: Int) = speaker.setGain(percent)

    fun music(action: String, arg: String) { player.command(action, arg) }

    fun musicVolume(percent: Int) { player.volume(percent) }

    fun musicRefresh() { player.refresh() }

    /** One photo as JPEG bytes, empty when it failed. Blocks; the core calls it off its event loop. */
    fun cameraShot(facing: String): ByteArray = camera.shot(facing)

    fun cameraProblem(): String = camera.problem()

    fun ambientLevel(): Int = mic.ambientLevel()

    fun nameMs(): Int = mic.nameMs

    fun wakeSensitivity(level: Int) = wake.setSensitivity(level)

    fun chime(name: String) = speaker.chime(name)

    fun say(text: String) = speak(text)

    /** Whether this tablet has a text-to-speech voice at all. Without one, [say] is silent. */
    fun canSay(): Boolean = canSpeak()

    fun bleOpen(name: String) = ble.open(name)

    fun bleSend(packet: ByteArray) = ble.send(packet)

    fun bleMtu(): Int = ble.mtu()

    fun bleDisconnect(delayMs: Int) = ble.disconnect(delayMs)

    fun bleClose() = ble.close()

    fun openArticle(url: String, title: String) {
        HubBus.openArticle?.invoke(url, title)
    }

    fun closeArticle() {
        HubBus.closeArticle?.invoke()
    }

    companion object {
        private const val TAG = "HubNative"
    }
}
