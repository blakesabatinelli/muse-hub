package home.musehub

import android.app.SearchManager
import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.media.AudioManager
import android.media.MediaMetadata
import android.media.session.MediaController
import android.media.session.MediaSessionManager
import android.media.session.PlaybackState
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.service.notification.NotificationListenerService
import android.util.Base64
import android.util.Log
import java.io.ByteArrayOutputStream
import org.json.JSONObject

/**
 * Exists only so Android lets the hub see and control other apps' media
 * sessions: that right comes with "notification access", which a person has
 * to grant once. The hub never reads a notification.
 */
class MediaWatch : NotificationListenerService()

/**
 * The hub as a remote control for a music app installed on the tablet,
 * Apple Music first. The music app does the playing with its own sign-in;
 * the hub shows what is on, and starts, pauses and skips it.
 *
 * Everything here runs on the main thread. [onState] gets a JSON snapshot
 * for the core on every change; album art goes straight to the screen.
 */
class MusicControl(private val context: Context, private val onState: (String) -> Unit) {
    private val handler = Handler(Looper.getMainLooper())
    private val sessions = context.getSystemService(Context.MEDIA_SESSION_SERVICE) as MediaSessionManager
    private val audio = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    private val watcher = ComponentName(context, MediaWatch::class.java)
    private var controller: MediaController? = null
    private var access = false
    private var listening = false
    private var artId = ""
    private var artData = ""
    private var webState: JSONObject? = null       // what the Apple Music web player last said, if it is loaded
    private var webAt = 0L                         // when it said so

    private val sessionsChanged = MediaSessionManager.OnActiveSessionsChangedListener { list -> pick(list ?: emptyList()) }

    private val callback = object : MediaController.Callback() {
        override fun onPlaybackStateChanged(state: PlaybackState?) = report()
        override fun onMetadataChanged(metadata: MediaMetadata?) = report()
        override fun onSessionDestroyed() {
            controller = null
            refreshSessions()
        }
    }

    fun start() = handler.post {
        HubBus.webMusicState = { json -> handler.post { onWeb(json) } }
        refreshSessions()
    }

    private fun onWeb(json: String) {
        webState = try { JSONObject(json) } catch (e: Exception) { null }
        webAt = System.currentTimeMillis()
        report()
    }

    /** The web player is the one to use unless a music app is actually holding a track. */
    private fun useWeb(): Boolean {
        if (HubBus.webMusic == null) return false
        // Only an app that is playing right now takes over. A leftover session from some
        // other app, holding an old title, must not hide the player the family signed in to.
        val appPlaying = controller?.playbackState?.state == PlaybackState.STATE_PLAYING
        return !appPlaying || webState?.optBoolean("playing") == true
    }

    /** Send the state and the art again, for a screen that just loaded. */
    fun refresh() = handler.post {
        refreshSessions()
        if (artData.isNotEmpty()) publishArt()
        HubBus.webMusicRefresh?.invoke()
    }

    private fun refreshSessions() {
        try {
            if (!listening) {
                sessions.addOnActiveSessionsChangedListener(sessionsChanged, watcher, handler)
                listening = true
            }
            access = true
            pick(sessions.getActiveSessions(watcher))
        } catch (e: SecurityException) {
            // Not allowed yet. Look again now and then: the grant can come from Settings or adb.
            access = false
            controller = null
            report()
            handler.removeCallbacks(retry)
            handler.postDelayed(retry, RETRY_MS)
        }
    }

    private val retry = Runnable { refreshSessions() }

    private fun pick(list: List<MediaController>) {
        val others = list.filter { it.packageName != context.packageName }
        val chosen = others.firstOrNull { it.packageName == APPLE_MUSIC }
            ?: others.firstOrNull { it.playbackState?.state == PlaybackState.STATE_PLAYING }
            ?: others.firstOrNull()
        if (chosen?.sessionToken != controller?.sessionToken) {
            controller?.unregisterCallback(callback)
            controller = chosen
            chosen?.registerCallback(callback, handler)
        }
        report()
    }

    private fun installed(pkg: String): Boolean = context.packageManager.getLaunchIntentForPackage(pkg) != null

    private fun label(pkg: String): String = try {
        val pm = context.packageManager
        pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString()
    } catch (e: Exception) {
        ""
    }

    private fun report() {
        if (useWeb()) {
            val state = webState
            val json = JSONObject()
            json.put("access", true)
            json.put("installed", true)
            json.put("package", "web")
            json.put("app", "Apple Music")
            json.put("title", state?.optString("title") ?: "")
            json.put("artist", state?.optString("artist") ?: "")
            json.put("album", state?.optString("album") ?: "")
            json.put("playing", state?.optBoolean("playing") ?: false)
            json.put("position_ms", maxOf(0L, state?.optLong("position") ?: 0L))
            json.put("duration_ms", maxOf(0L, state?.optLong("duration") ?: 0L))
            json.put("at", if (webAt > 0) webAt else System.currentTimeMillis())
            val top = audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
            json.put("volume", if (top > 0) audio.getStreamVolume(AudioManager.STREAM_MUSIC) * 100 / top else 0)
            json.put("art_id", state?.optString("art_id") ?: "")
            // The web player can also list things for the Music page, and says how far along it is.
            json.put("browse", true)
            json.put("status", when {
                state == null || !state.optBoolean("ready") -> "starting"
                !state.optBoolean("authorized") -> "signed_out"
                else -> "ready"
            })
            onState(json.toString())
            return
        }
        val active = controller
        val meta = active?.metadata
        val state = active?.playbackState
        val json = JSONObject()
        json.put("access", access)
        json.put("installed", installed(APPLE_MUSIC))
        json.put("package", active?.packageName ?: "")
        json.put("app", active?.let { label(it.packageName) } ?: "")
        json.put("title", meta?.getString(MediaMetadata.METADATA_KEY_TITLE) ?: "")
        json.put("artist", meta?.getString(MediaMetadata.METADATA_KEY_ARTIST)
            ?: meta?.getString(MediaMetadata.METADATA_KEY_ALBUM_ARTIST) ?: "")
        json.put("album", meta?.getString(MediaMetadata.METADATA_KEY_ALBUM) ?: "")
        json.put("playing", state?.state == PlaybackState.STATE_PLAYING || state?.state == PlaybackState.STATE_BUFFERING)
        json.put("position_ms", maxOf(0L, state?.position ?: 0L))
        json.put("duration_ms", maxOf(0L, meta?.getLong(MediaMetadata.METADATA_KEY_DURATION) ?: 0L))
        json.put("at", System.currentTimeMillis())
        val top = audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
        json.put("volume", if (top > 0) audio.getStreamVolume(AudioManager.STREAM_MUSIC) * 100 / top else 0)

        val art = meta?.getBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART)
            ?: meta?.getBitmap(MediaMetadata.METADATA_KEY_ART)
            ?: meta?.getBitmap(MediaMetadata.METADATA_KEY_DISPLAY_ICON)
        val id = if (art == null) "" else
            Integer.toHexString((json.getString("title") + "|" + json.getString("artist") + "|" +
                json.getString("album") + "|" + art.width + "x" + art.height).hashCode())
        if (id != artId) {
            artId = id
            artData = if (art == null) "" else encode(art)
            publishArt()
        }
        json.put("art_id", artId)
        onState(json.toString())
    }

    private fun encode(art: Bitmap): String = try {
        val scale = ART_PX.toFloat() / maxOf(art.width, art.height)
        val small = if (scale < 1f)
            Bitmap.createScaledBitmap(art, (art.width * scale).toInt().coerceAtLeast(1),
                (art.height * scale).toInt().coerceAtLeast(1), true) else art
        val out = ByteArrayOutputStream()
        small.compress(Bitmap.CompressFormat.JPEG, 82, out)
        "data:image/jpeg;base64," + Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
    } catch (e: RuntimeException) {
        Log.w(TAG, "album art could not be read: $e")
        ""
    }

    private fun publishArt() {
        HubBus.publish(JSONObject().put("type", "music_art").put("id", artId).put("data", artData).toString())
    }

    /** [action]: play, pause, toggle, next, previous, stop, search (with [arg] the words), open, access. */
    fun command(action: String, arg: String) = handler.post {
        val web = HubBus.webMusic
        Log.i(TAG, "command $action: web_player=${web != null} use_web=${useWeb()} app=${controller?.packageName ?: "none"}")
        if (action != "access" && web != null && useWeb()) {
            web(action, arg)
            return@post
        }
        if (web == null && action == "library") return@post     // the page asks by itself; nobody is waiting on a tap
        if (web == null && !installed(APPLE_MUSIC)) {
            // The player lives with the screen, and the screen is not up. Do not send people to an app that is not there.
            toast("The music player is still starting. Try again in a moment.")
            return@post
        }
        val controls = controller?.transportControls
        try {
            when (action) {
                "play" -> controls?.play() ?: openApp()
                "pause" -> controls?.pause()
                "toggle" -> if (controller?.playbackState?.state == PlaybackState.STATE_PLAYING) controls?.pause()
                            else controls?.play() ?: openApp()
                "next" -> controls?.skipToNext()
                "previous" -> controls?.skipToPrevious()
                "stop" -> controls?.pause()
                "search" -> search(arg)
                "open" -> openApp()
                "access" -> openAccessSettings()
            }
        } catch (e: RuntimeException) {
            Log.w(TAG, "music command $action failed: $e")
        }
    }

    private fun search(words: String) {
        val active = controller
        if (active != null && active.packageName == target()) {
            active.transportControls.playFromSearch(words, null)
            return
        }
        // The music app is not running. Ask it to play; it comes to the front to
        // do so, so bring the hub back once it has had a moment to start.
        val intent = Intent(MediaStore.INTENT_ACTION_MEDIA_PLAY_FROM_SEARCH)
            .setPackage(target())
            .putExtra(SearchManager.QUERY, words)
            .putExtra(MediaStore.EXTRA_MEDIA_FOCUS, "vnd.android.cursor.item/*")
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            context.startActivity(intent)
            handler.postDelayed({ bringHubBack() }, RETURN_MS)
        } catch (e: ActivityNotFoundException) {
            openApp()
        }
    }

    private fun target(): String =
        if (installed(APPLE_MUSIC)) APPLE_MUSIC else controller?.packageName ?: APPLE_MUSIC

    private fun openApp() {
        val intent = context.packageManager.getLaunchIntentForPackage(target())
        if (intent == null) {
            toast("Apple Music is not installed on this tablet.")
            return
        }
        context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }

    private fun bringHubBack() {
        context.startActivity(Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT))
    }

    private fun openAccessSettings() {
        try {
            context.startActivity(Intent("android.settings.ACTION_NOTIFICATION_LISTENER_SETTINGS")
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (e: ActivityNotFoundException) {
            toast("This tablet has no screen for that. Run tools/fire-setup.sh from a computer instead.")
        }
    }

    private fun toast(text: String) {
        HubBus.publish(JSONObject().put("type", "toast").put("level", "error").put("text", text).toString())
    }

    /** The tablet's media volume, 0 to 100. The agents' voices use the same volume. */
    fun volume(percent: Int) = handler.post {
        val top = audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
        audio.setStreamVolume(AudioManager.STREAM_MUSIC, (percent.coerceIn(0, 100) * top + 50) / 100, 0)
        report()
    }

    companion object {
        private const val TAG = "HubMusic"
        const val APPLE_MUSIC = "com.apple.android.music"
        private const val ART_PX = 360
        private const val RETRY_MS = 5000L
        private const val RETURN_MS = 4000L
    }
}
