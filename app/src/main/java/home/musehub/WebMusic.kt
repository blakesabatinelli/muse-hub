package home.musehub

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.text.TextUtils
import android.util.Base64
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener

/**
 * Apple Music's own web player, music.apple.com, kept inside the hub.
 *
 * For tablets too old for Apple's Android app. The page plays with the
 * family's own sign-in, exactly as it would in a browser; the hub keeps it
 * alive out of sight, shows it when someone wants to sign in or browse, and
 * talks to the player object the page itself creates to read what is playing
 * and to play, pause, skip and search. Nothing is taken out of the page but
 * the title, artist, album, timings and cover address.
 *
 * This leans on how Apple's page happens to be built. If Apple changes it,
 * the controls stop working until this file is updated; the page itself, used
 * by hand, keeps working.
 *
 * Main thread only.
 */
class WebMusic(private val activity: Activity, private val root: FrameLayout,
               private val afterHide: () -> Unit) {
    private val handler = Handler(Looper.getMainLooper())
    private val prefs = activity.getSharedPreferences("music", Context.MODE_PRIVATE)
    private var panel: LinearLayout? = null
    private var stage: FrameLayout? = null
    private var web: WebView? = null
    private var popup: WebView? = null
    private var artUrl = ""
    private var artId = ""
    private var artData = ""
    private var lastState = ""
    private var ready = false                       // the page's player object exists
    private var waiting: Pair<String, String>? = null    // asked for before the page had loaded
    private var signedIn = false
    private var storefront = "us"
    private var pageLoaded = false
    private var lastSearch = ""
    private var pageErrors = 0
    private var sawSignedOut = false                // the page was seen signed out, so a sign-in is news
    private var listNo = 0                          // the list the screen is waiting for; older ones are dropped
    private var listFor = ""
    private var listQuery = ""
    private var owedList: Pair<String, String>? = null   // a list asked for before the player was ready
    private val thumbs = object : LinkedHashMap<String, String>(64, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, String>?) = size > THUMBS_KEPT
    }
    private val thumbPool = Executors.newFixedThreadPool(2)
    private val pageImages = HashMap<String, Pair<Int, (String) -> Unit>>()   // pictures the page is fetching for the hub
    private var imageNo = 0
    private var imageFailures = 0

    val visible: Boolean get() = panel?.visibility == View.VISIBLE

    /** Bring the player back after a restart if the family has used it before. */
    fun restore() {
        if (prefs.getBoolean("used", false)) ensure()
    }

    fun show() {
        ensure()
        Log.i(TAG, "showing the player (created=${web != null})")
        panel?.visibility = View.VISIBLE
        panel?.bringToFront()
    }

    fun hide() {
        popup?.let { closePopup() }
        panel?.visibility = View.INVISIBLE      // still attached, so the music keeps playing
        afterHide()
    }

    fun back(): Boolean {
        if (!visible) return false
        val top = popup
        when {
            top != null -> if (top.canGoBack()) top.goBack() else closePopup()
            web?.canGoBack() == true -> web?.goBack()
            else -> hide()
        }
        return true
    }

    fun destroy() {
        handler.removeCallbacks(poll)
        thumbPool.shutdownNow()
        closePopup()
        web?.let {
            it.stopLoading()
            stage?.removeView(it)
            it.destroy()
        }
        web = null
        panel?.let { root.removeView(it) }
        panel = null
    }

    /**
     * [action]: play, pause, toggle, next, previous, stop, open; search (play what best matches
     * [arg]); find (list what matches [arg]); library (list recent and saved things); play_item
     * (play the row [arg], "kind:id").
     */
    fun command(action: String, arg: String) {
        if (action == "open") {
            if (!visible) show()
            return
        }
        ensure()
        if (action == "find" || action == "library") {
            list(action, arg)
            return
        }
        if (action == "play_item") {
            playItem(arg)
            return
        }
        Log.i(TAG, "asked to $action (player ready=$ready signed_in=$signedIn page_loaded=$pageLoaded)")
        if (action == "search" && ready && !signedIn) {
            // Without a sign-in Apple plays 30-second samples at best. Say so and show where to sign in.
            say("Sign in to Apple Music first. Then ask again.")
            show()
            return
        }
        if (!ready) {
            // The page is still loading (a cold start takes several seconds on this tablet), or
            // Apple's page has no player the hub can talk to on this web view.
            if (action == "play" || action == "search") {
                waiting = Pair(action, arg)
                if (action == "search") say("Opening Apple Music to find $arg")
                handler.removeCallbacks(giveUp)
                handler.postDelayed(giveUp, WAIT_MS)
            }
            return
        }
        if (action == "search") say("Looking for $arg on Apple Music")
        val script = when (action) {
            "play" -> "$PLAYER.play()"
            "pause", "stop" -> "$PLAYER.pause()"
            "toggle" -> "(function(){var p=$PLAYER;return (p.isPlaying||p.playbackState===2)?p.pause():p.play();})()"
            "next" -> "$PLAYER.skipToNextItem()"
            "previous" -> "$PLAYER.skipToPreviousItem()"
            "search" -> {
                lastSearch = arg
                SEARCH.replace("__QUERY__", JSONObject.quote(arg))
            }
            else -> return
        }
        js("(function(){try{var r=$script;if(r&&r.catch)r.catch(function(e){console.log('HUBMUSIC $action failed '+String(e).slice(0,160));});}" +
            "catch(e){console.log('HUBMUSIC $action failed '+String(e).slice(0,160));}})()")
    }

    /** The hub could not drive the player: put Apple's own search results on screen for a finger instead. */
    private fun searchByHand(words: String) {
        Log.i(TAG, "falling back to Apple's search page")
        web?.loadUrl("https://music.apple.com/$storefront/search?term=" + java.net.URLEncoder.encode(words, "UTF-8"))
        show()
    }

    private val giveUp = Runnable {
        val (action, arg) = waiting ?: return@Runnable
        waiting = null
        Log.i(TAG, "the page's player never appeared (page_loaded=$pageLoaded)")
        if (!pageLoaded) {
            // Reloading a page that is still coming down only makes it slower. Say what is going on.
            say("Apple Music is still loading. Check the tablet's Wi-Fi, then try again.")
            return@Runnable
        }
        if (action == "search") {
            say("Apple Music is open. Pick what to play.")
            searchByHand(arg)
        } else {
            show()
        }
    }

    // -- Lists for the hub's own Music page ---------------------------------------------

    private fun publishList(what: String, query: String, status: String, sections: JSONArray = JSONArray()) {
        HubBus.publish(JSONObject().put("type", "music_list").put("for", what).put("query", query)
            .put("status", status).put("sections", sections).toString())
    }

    private fun list(what: String, query: String) {
        listNo++
        listFor = what
        listQuery = query
        owedList = null
        when {
            !ready -> {
                owedList = Pair(what, query)        // sent the moment the player is there
                publishList(what, query, "starting")
            }
            !signedIn -> publishList(what, query, "signed_out")
            else -> {
                publishList(what, query, "loading")
                val script = if (what == "find") FIND.replace("__QUERY__", JSONObject.quote(query)) else LIBRARY
                js(script.replace("__N__", listNo.toString()))
                val asked = listNo
                handler.postDelayed({
                    if (asked == listNo && listFor.isNotEmpty()) {
                        listFor = ""
                        publishList(what, query, "failed")
                    }
                }, LIST_MS)
            }
        }
    }

    /** The page says list [number] is ready: read it out, check every field, pass it on. */
    private fun collectList(number: Int, failed: Boolean) {
        if (number != listNo || listFor.isEmpty()) return
        val what = listFor
        val query = listQuery
        if (failed) {
            listFor = ""
            publishList(what, query, "failed")
            return
        }
        web?.evaluateJavascript("JSON.stringify(window.__hubList||null)") { raw ->
            if (number != listNo || listFor.isEmpty()) return@evaluateJavascript
            listFor = ""
            val sections = JSONArray()
            val wanted = ArrayList<Pair<String, String>>()
            try {
                val text = JSONTokener(raw ?: "null").nextValue() as? String
                val given = JSONObject(text ?: "{}").optJSONArray("sections") ?: JSONArray()
                for (i in 0 until minOf(given.length(), MAX_SECTIONS)) {
                    val section = given.optJSONObject(i) ?: continue
                    val rows = section.optJSONArray("items") ?: continue
                    val items = JSONArray()
                    for (j in 0 until minOf(rows.length(), MAX_ROWS)) {
                        val row = rows.optJSONObject(j) ?: continue
                        val item = row.optString("item")
                        val title = row.optString("title").trim().take(120)
                        if (!ITEM.matches(item) || title.isEmpty()) continue
                        val art = row.optString("art")
                        val artKey = if (art.isNotEmpty() && allowed(art)) "t" + Integer.toHexString(art.hashCode()) else ""
                        if (artKey.isNotEmpty()) wanted.add(Pair(artKey, art))
                        items.put(JSONObject().put("item", item).put("kind", KINDS[item.substringBefore(':')] ?: "song")
                            .put("title", title).put("sub", row.optString("sub").trim().take(120)).put("art_id", artKey))
                    }
                    if (items.length() > 0) sections.put(JSONObject()
                        .put("title", section.optString("title").trim().take(40)).put("items", items))
                }
            } catch (e: Exception) {
                Log.w(TAG, "the list could not be read: ${e.javaClass.simpleName}")
            }
            Log.i(TAG, "list for $what: ${sections.length()} sections")
            publishList(what, query, if (sections.length() > 0) "ok" else "none", sections)
            wanted.distinctBy { it.first }.take(MAX_THUMBS).forEach { (key, address) -> thumb(key, address) }
        }
    }

    private fun thumb(key: String, address: String) {
        val kept = thumbs[key]
        if (kept != null) {
            publishThumb(key, kept)
            return
        }
        image(address, 80_000) { data ->
            if (data.isNotEmpty()) {
                thumbs[key] = data
                publishThumb(key, data)
            }
        }
    }

    private fun publishThumb(key: String, data: String) {
        HubBus.publish(JSONObject().put("type", "music_thumb").put("id", key).put("data", data).toString())
    }

    private fun playItem(item: String) {
        if (!ITEM.matches(item)) return
        if (!ready || !signedIn) {
            say(if (!ready) "Apple Music is still starting. Try again in a moment." else "Sign in to Apple Music first.")
            return
        }
        val kind = item.substringBefore(':')
        val id = item.substringAfter(':')
        Log.i(TAG, "asked to play a $kind")
        if (kind == "artists") {
            // An artist is a place to look, not a thing to play: answer with their songs and albums.
            listNo++
            listFor = "find"
            owedList = null
            val asked = listNo
            val query = listQuery
            publishList("find", query, "loading")
            js(ARTIST.replace("__ID__", JSONObject.quote(id)).replace("__N__", asked.toString()))
            handler.postDelayed({
                if (asked == listNo && listFor.isNotEmpty()) {
                    listFor = ""
                    publishList("find", query, "failed")
                }
            }, LIST_MS)
            return
        }
        js(PLAY_ITEM.replace("__KIND__", JSONObject.quote(kind)).replace("__ID__", JSONObject.quote(id)))
    }

    private fun say(text: String) {
        HubBus.publish(JSONObject().put("type", "toast").put("level", "info").put("text", text).toString())
    }

    /** Send the last state and cover again, for a dashboard that just loaded. */
    fun refresh() {
        lastState = ""
        if (artData.isNotEmpty()) publishArt()
        if (web == null) HubBus.webMusicState?.invoke(JSONObject().put("ready", false).toString())
    }

    private fun js(script: String) {
        web?.evaluateJavascript(script, null)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configure(view: WebView) {
        val settings = view.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.databaseEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.mediaPlaybackRequiresUserGesture = false       // "Hey Bob, play..." has no finger on the screen
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        settings.setGeolocationEnabled(false)
        settings.saveFormData = false
        settings.setSupportMultipleWindows(true)                // Apple's sign-in opens in a window of its own
        settings.javaScriptCanOpenWindowsAutomatically = true
        // An embedded web view announces itself; some sign-in pages refuse those.
        settings.userAgentString = settings.userAgentString.replace("; wv", "").replace("Version/4.0 ", "")
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, true)   // the sign-in frame is on another Apple host
        view.setDownloadListener { _, _, _, _, _ -> }
    }

    private fun allowed(url: String): Boolean {
        val host = try { URL(url).host.lowercase() } catch (e: Exception) { return false }
        return url.startsWith("https://") && HOSTS.any { host == it || host.endsWith(".$it") }
    }

    private val pages = object : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
            !allowed(request.url.toString())            // Apple's own sites only; no app links, no stores

        override fun onPageFinished(view: WebView, url: String) {
            if (view === web) {
                pageLoaded = true
                Log.i(TAG, "page finished: " + (android.net.Uri.parse(url).host ?: "?"))
                js(PROBE_EME)
            }
            CookieManager.getInstance().flush()
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: android.webkit.WebResourceError) {
            if (request.isForMainFrame) Log.w(TAG, "page failed to load: ${error.errorCode} ${error.description}")
        }
    }

    private val chrome = object : WebChromeClient() {
        override fun onPermissionRequest(request: PermissionRequest) {
            // Protected playback (the songs are DRM-wrapped) and nothing else: no camera, no microphone.
            val wanted = request.resources.filter { it == PermissionRequest.RESOURCE_PROTECTED_MEDIA_ID }
            if (wanted.isNotEmpty() && allowed(request.origin.toString())) request.grant(wanted.toTypedArray())
            else request.deny()
        }

        override fun onConsoleMessage(message: ConsoleMessage): Boolean {
            val text = message.message() ?: return true
            if (text.startsWith("HUBMUSIC list ")) {
                // "HUBMUSIC list ready 12" or "HUBMUSIC list failed 12 <why>": the rows stay in the page until asked for.
                val parts = text.split(' ')
                val number = parts.getOrNull(3)?.toIntOrNull() ?: return true
                Log.i(TAG, text.take(120))
                handler.post { collectList(number, parts.getOrNull(2) != "ready") }
            } else if (text.startsWith("HUBMUSIC img ")) {
                val parts = text.split(' ')
                val key = parts.getOrNull(3) ?: return true
                handler.post { collectImage(key, parts.getOrNull(2) == "ready") }
            } else if (text.startsWith("HUBMUSIC play_item failed")) {
                Log.i(TAG, text.take(200))
                handler.post { say("Apple Music could not play that. Try another, or tap Browse to pick it there.") }
            } else if (text.startsWith("HUBMUSIC")) {
                Log.i(TAG, text.take(300))
                if (text.startsWith("HUBMUSIC search failed") || text.startsWith("HUBMUSIC search found nothing")) {
                    val words = lastSearch
                    if (words.isNotEmpty()) handler.post {
                        say("Apple Music is open. Pick what to play.")
                        searchByHand(words)
                    }
                }
            } else if (message.messageLevel() == ConsoleMessage.MessageLevel.ERROR && pageErrors < 12) {
                pageErrors++
                Log.i(TAG, "page error: " + text.take(160))     // tells an outdated web view from a signed-out page
            }
            return true
        }

        override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean {
            val transport = resultMsg.obj as? WebView.WebViewTransport ?: return false
            closePopup()
            val child = WebView(activity)
            configure(child)
            child.webViewClient = pages
            child.webChromeClient = this
            stage?.addView(child, FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
            popup = child
            transport.webView = child
            resultMsg.sendToTarget()
            return true
        }

        override fun onCloseWindow(window: WebView) {
            if (window === popup) closePopup()
        }
    }

    private fun closePopup() {
        val child = popup ?: return
        popup = null
        stage?.removeView(child)
        child.destroy()
    }

    private fun dp(value: Int): Int = TypedValue.applyDimension(
        TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), activity.resources.displayMetrics).toInt()

    private fun ensure() {
        if (web != null) return
        try {
            build()
        } catch (e: RuntimeException) {
            Log.e(TAG, "the player could not be created", e)
            say("The music player could not start: ${e.javaClass.simpleName}")
        }
    }

    private fun build() {
        val bar = LinearLayout(activity)
        bar.orientation = LinearLayout.HORIZONTAL
        bar.gravity = Gravity.CENTER_VERTICAL
        bar.setBackgroundColor(Color.rgb(20, 20, 22))
        bar.setPadding(dp(20), 0, dp(8), 0)
        val heading = TextView(activity)
        heading.text = "Apple Music. Sign in once; the hub plays from here."
        heading.setTextColor(Color.rgb(236, 233, 227))
        heading.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
        heading.maxLines = 1
        heading.ellipsize = TextUtils.TruncateAt.END
        bar.addView(heading, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        val close = TextView(activity)
        close.text = "Back to the hub"
        close.setTextColor(Color.WHITE)
        close.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f)
        close.typeface = Typeface.DEFAULT_BOLD
        close.gravity = Gravity.CENTER
        close.setPadding(dp(24), 0, dp(24), 0)
        close.setOnClickListener { hide() }
        bar.addView(close, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(56)))

        val page = WebView(activity)
        page.setBackgroundColor(Color.BLACK)
        configure(page)
        page.webViewClient = pages
        page.webChromeClient = chrome

        val holder = FrameLayout(activity)
        holder.addView(page, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        val column = LinearLayout(activity)
        column.orientation = LinearLayout.VERTICAL
        column.setBackgroundColor(Color.BLACK)
        column.isClickable = true
        column.addView(bar, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(56)))
        column.addView(holder, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        column.visibility = View.INVISIBLE
        root.addView(column, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))

        panel = column
        stage = holder
        web = page
        prefs.edit().putBoolean("used", true).apply()
        Log.i(TAG, "loading the Apple Music web player")
        page.loadUrl(HOME)
        handler.removeCallbacks(poll)
        handler.postDelayed(poll, POLL_MS)
    }

    private val poll = object : Runnable {
        override fun run() {
            val page = web ?: return
            page.evaluateJavascript(READ) { raw -> onRead(raw) }
            handler.postDelayed(this, POLL_MS)
        }
    }

    private fun onRead(raw: String?) {
        val text = try {
            JSONTokener(raw ?: "null").nextValue() as? String ?: return
        } catch (e: Exception) {
            return
        }
        val state = try { JSONObject(text) } catch (e: Exception) { return }
        ready = state.optBoolean("ready")
        val nowSignedIn = state.optBoolean("authorized")
        if (ready && !nowSignedIn) sawSignedOut = true
        if (ready && nowSignedIn && sawSignedOut) {
            // Somebody just signed in. That is all the Apple page was up for: back to the hub.
            sawSignedOut = false
            Log.i(TAG, "signed in")
            if (visible) {
                say("Signed in to Apple Music.")
                hide()
            }
        }
        signedIn = nowSignedIn
        if (ready) owedList?.let { (what, query) ->
            owedList = null
            list(what, query)
        }
        val country = state.optString("storefront")
        if (country.matches(Regex("[a-z]{2}"))) {
            storefront = country
        }
        if (ready) waiting?.let { (action, arg) ->
            waiting = null
            handler.removeCallbacks(giveUp)
            command(action, arg)
        }
        val art = state.optString("art")
        if (art != artUrl) {
            artUrl = art
            artId = if (art.isEmpty()) "" else Integer.toHexString(art.hashCode())
            artData = ""
            publishArt()
            if (art.isNotEmpty()) fetchArt(art, artId)
        }
        state.remove("art")
        state.put("art_id", artId)
        val shaped = state.toString()
        // Position moves every time; only tell the core when something a person would notice changed.
        val key = JSONObject(shaped).apply { remove("position") }.toString()
        val listener = HubBus.webMusicState ?: return      // the hub's service is not up yet: tell it next time
        if (key != lastState) {
            lastState = key
            Log.i(TAG, "player: ready=${state.optBoolean("ready")} signed_in=${state.optBoolean("authorized")} " +
                "playing=${state.optBoolean("playing")} has_track=${state.optString("title").isNotEmpty()}")
            listener(shaped)
        }
    }

    private fun fetchArt(address: String, id: String) {
        if (!allowed(address)) {
            Log.i(TAG, "cover address is not on an Apple host; left out")
            return
        }
        image(address, 400_000) { data ->
            if (id == artId && data.isNotEmpty()) {
                artData = data
                publishArt()
            }
        }
    }

    /**
     * Fetch a picture from one of Apple's hosts as a data URL; [then] runs on the main thread,
     * with "" when it could not be had. Tried from the app first; if this tablet's own network
     * stack cannot (old certificates), the page fetches it instead, the way it shows its own covers.
     */
    private fun image(address: String, limit: Int, then: (String) -> Unit) {
        thumbPool.execute {
            var data = ""
            var why = ""
            try {
                val connection = URL(address).openConnection() as HttpURLConnection
                connection.connectTimeout = 8000
                connection.readTimeout = 8000
                connection.instanceFollowRedirects = false
                val code = connection.responseCode
                val type = connection.contentType ?: ""
                if (code == 200 && (type.startsWith("image/jpeg") || type.startsWith("image/png"))) {
                    val bytes = connection.inputStream.use { it.readBytes() }
                    if (bytes.size in 1..limit) {
                        data = "data:" + type.substringBefore(';') + ";base64," + Base64.encodeToString(bytes, Base64.NO_WRAP)
                    } else why = "size ${bytes.size}"
                } else why = "http $code ${type.take(24)}"
            } catch (e: Exception) {
                why = e.javaClass.simpleName
            }
            handler.post {
                if (data.isNotEmpty()) {
                    then(data)
                } else {
                    if (imageFailures++ < 6) Log.i(TAG, "picture not fetched by the app ($why); asking the page")
                    imageViaPage(address, limit, then)
                }
            }
        }
    }

    private fun imageViaPage(address: String, limit: Int, then: (String) -> Unit) {
        val page = web
        if (page == null || !pageLoaded) {
            then("")
            return
        }
        val key = "i" + (++imageNo)
        pageImages[key] = Pair(limit, then)
        handler.postDelayed({ pageImages.remove(key)?.second?.invoke("") }, 15000L)
        js(PAGE_IMAGE.replace("__KEY__", JSONObject.quote(key)).replace("__URL__", JSONObject.quote(address)))
    }

    /** The page says picture [key] is in window.__hubImg (or could not be fetched). */
    private fun collectImage(key: String, ok: Boolean) {
        val (limit, then) = pageImages.remove(key) ?: return
        if (!ok) {
            then("")
            return
        }
        web?.evaluateJavascript("(function(){var m=window.__hubImg||{};var d=m[${JSONObject.quote(key)}]||'';delete m[${JSONObject.quote(key)}];return d;})()") { raw ->
            val data = try { JSONTokener(raw ?: "\"\"").nextValue() as? String ?: "" } catch (e: Exception) { "" }
            val fine = data.length <= limit * 2 && (data.startsWith("data:image/jpeg;base64,") || data.startsWith("data:image/png;base64,"))
            then(if (fine) data else "")
        } ?: then("")
    }

    private fun publishArt() {
        HubBus.publish(JSONObject().put("type", "music_art").put("id", artId).put("data", artData).toString())
    }

    companion object {
        private const val TAG = "HubMusic"
        private const val HOME = "https://music.apple.com/"
        private const val POLL_MS = 2000L
        // How long to wait for the page's player before showing the page instead. A cold start on a
        // Fire HD 8 takes most of a minute.
        private const val WAIT_MS = 75000L
        private const val LIST_MS = 20000L
        private const val MAX_SECTIONS = 6
        private const val MAX_ROWS = 25
        private const val MAX_THUMBS = 60
        private const val THUMBS_KEPT = 120
        private val ITEM = Regex("^(songs|albums|playlists|stations|artists|library-songs|library-albums|library-playlists):[A-Za-z0-9._-]{1,80}$")
        private val KINDS = mapOf("songs" to "song", "library-songs" to "song", "albums" to "album",
            "library-albums" to "album", "playlists" to "playlist", "library-playlists" to "playlist",
            "stations" to "station", "artists" to "artist")
        private val HOSTS = listOf("apple.com", "mzstatic.com", "icloud.com", "cdn-apple.com")

        /** The player object Apple's page creates for itself. */
        private const val PLAYER = "MusicKit.getInstance()"

        private const val READ = "(function(){try{" +
            "var p=window.MusicKit&&MusicKit.getInstance&&MusicKit.getInstance();" +
            "if(!p)return JSON.stringify({ready:false});" +
            "var it=p.nowPlayingItem,a=(it&&it.attributes)||{};" +
            "var raw=(a.artwork&&a.artwork.url)||(it&&it.artwork&&it.artwork.url)||(it&&it.artworkURL)||'';" +
            "if(!raw){try{var ms=navigator.mediaSession&&navigator.mediaSession.metadata;var pics=(ms&&ms.artwork)||[];" +
            "if(pics.length)raw=pics[pics.length-1].src||'';}catch(e){}}" +
            "var art=raw?String(raw).replace('{w}','360').replace('{h}','360').replace('{f}','jpg').replace('{c}','bb'):'';" +
            "return JSON.stringify({ready:true,authorized:!!p.isAuthorized,storefront:String(p.storefrontId||'').slice(0,2),playing:!!(p.isPlaying||p.playbackState===2)," +
            "title:String(a.name||'').slice(0,120),artist:String(a.artistName||'').slice(0,120),album:String(a.albumName||'').slice(0,120)," +
            "position:Math.round((p.currentPlaybackTime||0)*1000),duration:Math.round((p.currentPlaybackDuration||0)*1000),art:art});" +
            "}catch(e){return JSON.stringify({ready:false});}})()"

        /** Find what best matches the words and play it: the top result, or the songs when the top result is an artist. */
        private const val SEARCH = "(async function(q){var p=MusicKit.getInstance();" +
            "var r=await p.api.music('/v1/catalog/'+(p.storefrontId||'us')+'/search'," +
            "{term:q,types:'songs,albums,playlists,artists',limit:20,'with':'topResults'});" +
            "var res=(r&&r.data&&r.data.results)||{};var top=res.top&&res.top.data&&res.top.data[0];" +
            "var songs=(res.songs&&res.songs.data)||[];var q2={startPlaying:true};" +
            "if(top&&top.type==='songs'){q2.song=top.id;}" +
            "else if(top&&top.type==='albums'){q2.album=top.id;}" +
            "else if(top&&top.type==='playlists'){q2.playlist=top.id;}" +
            "else if(songs.length){q2.songs=songs.map(function(s){return s.id;});}" +
            "else if(res.albums&&res.albums.data&&res.albums.data[0]){q2.album=res.albums.data[0].id;}" +
            "else if(res.playlists&&res.playlists.data&&res.playlists.data[0]){q2.playlist=res.playlists.data[0].id;}" +
            "else{console.log('HUBMUSIC search found nothing');return;}" +
            "await p.setQueue(q2);await p.play();console.log('HUBMUSIC search playing '+(top?top.type:'songs'));" +
            "})(__QUERY__)"

        /** Shared by the list scripts: one row per thing, nothing but its kind, id, name, byline and cover address. */
        private const val ROWS = "function art(a){return a&&a.artwork&&a.artwork.url?String(a.artwork.url)" +
            ".replace('{w}','120').replace('{h}','120').replace('{f}','jpg').replace('{c}','bb'):'';}" +
            "function rows(list){return (list||[]).map(function(x){var a=x.attributes||{};" +
            "return {item:String(x.type)+':'+String(x.id),title:String(a.name||'').slice(0,120)," +
            "sub:String(a.artistName||a.curatorName||'').slice(0,120),art:art(a)};});}" +
            "function done(n,sections){window.__hubList={n:n,sections:sections.filter(function(s){return s.items.length;})};" +
            "console.log('HUBMUSIC list ready '+n);}"

        /** List what matches the words: songs, albums and playlists. Nothing plays. */
        private const val FIND = "(async function(q,n){" + ROWS +
            "var p=MusicKit.getInstance();" +
            "var r=await p.api.music('/v1/catalog/'+(p.storefrontId||'us')+'/search',{term:q,types:'artists,songs,albums,playlists',limit:12,'with':'topResults'});" +
            "var res=(r&&r.data&&r.data.results)||{};" +
            "var songs=rows(res.songs&&res.songs.data);" +
            "window.__hubSongs=songs.map(function(s){return s.item.split(':')[1];});" +
            "var ok={artists:1,songs:1,albums:1,playlists:1};" +
            "var top=rows(((res.top&&res.top.data)||[]).filter(function(x){return ok[x.type];})).slice(0,4);" +
            "done(n,[{title:'Best matches',items:top},{title:'Artists',items:rows(res.artists&&res.artists.data).slice(0,4)}," +
            "{title:'Songs',items:songs},{title:'Albums',items:rows(res.albums&&res.albums.data)}," +
            "{title:'Playlists',items:rows(res.playlists&&res.playlists.data)}]);" +
            "})(__QUERY__,__N__).catch(function(e){console.log('HUBMUSIC list failed __N__ '+String(e).slice(0,120));})"

        /** One artist: their top songs and their albums. */
        private const val ARTIST = "(async function(id,n){" + ROWS +
            "var p=MusicKit.getInstance();" +
            "var r=await p.api.music('/v1/catalog/'+(p.storefrontId||'us')+'/artists/'+id,{views:'top-songs,full-albums'});" +
            "var a=(r&&r.data&&r.data.data&&r.data.data[0])||{};var v=a.views||{};" +
            "var songs=rows(v['top-songs']&&v['top-songs'].data);" +
            "window.__hubSongs=songs.map(function(s){return s.item.split(':')[1];});" +
            "var name=String((a.attributes&&a.attributes.name)||'').slice(0,30);" +
            "done(n,[{title:name?'Top songs by '+name:'Top songs',items:songs},{title:'Albums',items:rows(v['full-albums']&&v['full-albums'].data)}]);" +
            "})(__ID__,__N__).catch(function(e){console.log('HUBMUSIC list failed __N__ '+String(e).slice(0,120));})"

        /** What this account played lately and the playlists it keeps. Either half may fail on its own. */
        private const val LIBRARY = "(async function(n){" + ROWS +
            "var p=MusicKit.getInstance();var recent=[],lists=[];" +
            "try{var a=await p.api.music('/v1/me/recent/played',{limit:10});recent=rows(a&&a.data&&a.data.data);}catch(e){console.log('HUBMUSIC recent failed '+String(e).slice(0,80));}" +
            "try{var b=await p.api.music('/v1/me/library/playlists',{limit:25});lists=rows(b&&b.data&&b.data.data);}catch(e){console.log('HUBMUSIC playlists failed '+String(e).slice(0,80));}" +
            "window.__hubSongs=[];" +
            "done(n,[{title:'Recently played',items:recent},{title:'Your playlists',items:lists}]);" +
            "})(__N__).catch(function(e){console.log('HUBMUSIC list failed __N__ '+String(e).slice(0,120));})"

        /** Play one row. A song from the last search brings the songs listed after it along, so the music does not stop after one. */
        private const val PLAY_ITEM = "(async function(kind,id){var p=MusicKit.getInstance();var q={startPlaying:true};" +
            "var songs=window.__hubSongs||[];var at=songs.indexOf(id);" +
            "if(kind==='songs'&&at>=0){q.songs=songs.slice(at);}" +
            "else if(kind==='songs'||kind==='library-songs'){q.song=id;}" +
            "else if(kind==='albums'||kind==='library-albums'){q.album=id;}" +
            "else if(kind==='playlists'||kind==='library-playlists'){q.playlist=id;}" +
            "else if(kind==='stations'){q.station=id;}else{return;}" +
            "await p.setQueue(q);await p.play();console.log('HUBMUSIC play_item playing '+kind);" +
            "})(__KIND__,__ID__).catch(function(e){console.log('HUBMUSIC play_item failed '+String(e).slice(0,160));})"

        /** The page fetches a picture and holds it as a data URL until the hub collects it. */
        private const val PAGE_IMAGE = "(function(key,url){try{var im=new Image();im.crossOrigin='anonymous';" +
            "im.onload=function(){try{var c=document.createElement('canvas');c.width=im.naturalWidth;c.height=im.naturalHeight;" +
            "c.getContext('2d').drawImage(im,0,0);(window.__hubImg=window.__hubImg||{})[key]=c.toDataURL('image/jpeg',0.82);" +
            "console.log('HUBMUSIC img ready '+key);}catch(e){console.log('HUBMUSIC img failed '+key+' '+String(e).slice(0,80));}};" +
            "im.onerror=function(){console.log('HUBMUSIC img failed '+key+' load');};im.src=url;" +
            "}catch(e){console.log('HUBMUSIC img failed '+key+' '+String(e).slice(0,80));}})(__KEY__,__URL__)"

        private const val PROBE_EME = "(function(){try{" +
            "console.log('HUBMUSIC page '+location.host+' player '+(window.MusicKit?'present':'absent'));" +
            "if(!navigator.requestMediaKeySystemAccess){console.log('HUBMUSIC drm unavailable in this web view');return;}" +
            "navigator.requestMediaKeySystemAccess('com.widevine.alpha',[{initDataTypes:['cenc']," +
            "audioCapabilities:[{contentType:'audio/mp4; codecs=\"mp4a.40.2\"'}]}])" +
            ".then(function(){console.log('HUBMUSIC drm widevine available');}," +
            "function(e){console.log('HUBMUSIC drm widevine refused '+e);});" +
            "}catch(e){console.log('HUBMUSIC probe failed '+e);}})()"
    }
}
