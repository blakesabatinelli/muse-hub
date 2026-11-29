package home.musehub

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import org.json.JSONObject

/**
 * The screen: one full-screen WebView showing the bundled UI. It renders what
 * the core publishes and passes taps back. It never loads anything from the
 * network.
 */
class MainActivity : Activity() {
    private lateinit var web: WebView
    private lateinit var root: FrameLayout
    @Volatile private var pageReady = false

    // The article reader: a second web view over the dashboard, created when a
    // headline is opened and destroyed when it closes.
    private var reader: LinearLayout? = null
    private var readerWeb: WebView? = null
    private val handler = Handler(Looper.getMainLooper())
    private val readerTimeout = Runnable { closeReader() }
    private val readerSites = LinkedHashSet<String>()      // pages the open article visited, to forget on close

    // Apple Music's web player, for tablets Apple's own app no longer supports.
    private lateinit var music: WebMusic
    private var askedForCamera = false
    private var uiRootNow = ""                  // where the page on screen came from; "" is the app itself
    private var uiBase = ASSET_ROOT

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        web = WebView(this)
        web.setBackgroundColor(Color.BLACK)
        web.settings.javaScriptEnabled = true
        web.settings.blockNetworkLoads = true
        web.settings.allowContentAccess = false
        // Live updates keep the screens in the app's own files, so the page may be a file. A page
        // still cannot read other files from script.
        web.settings.allowFileAccess = true
        web.settings.allowFileAccessFromFileURLs = false
        web.settings.allowUniversalAccessFromFileURLs = false
        web.settings.setSupportZoom(false)
        web.settings.textZoom = 100
        web.overScrollMode = View.OVER_SCROLL_NEVER
        web.isLongClickable = false
        web.setOnLongClickListener { true }
        web.addJavascriptInterface(JsBridge(), "HubNative")
        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                !request.url.toString().startsWith(uiBase)          // never leave the hub's own screens

            override fun onPageFinished(view: WebView, url: String) {
                if (!url.startsWith(uiBase)) return
                pageReady = true
                HubBus.loadedRoot = uiRootNow
                if (HubBus.uiRoot == uiRootNow) HubBus.uiReady?.invoke()
                HubBus.fatal?.let { deliver(toast(it)) }
                HubBus.command("{\"cmd\":\"get_state\"}")
            }
        }
        root = FrameLayout(this)
        root.addView(web, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        setContentView(root)
        HubBus.toScreen = { json -> runOnUiThread { deliver(json) } }
        HubBus.openArticle = { url, title -> runOnUiThread { openReader(url, title) } }
        HubBus.closeArticle = { runOnUiThread { closeReader() } }
        // An agent allowed to use the camera asked to look and the app has not been allowed yet: ask once per start.
        HubBus.askForCamera = {
            runOnUiThread {
                if (!askedForCamera && checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
                    askedForCamera = true
                    requestPermissions(arrayOf(Manifest.permission.CAMERA), CAMERA_REQUEST)
                }
            }
        }
        music = WebMusic(this, root) { goImmersive() }
        HubBus.webMusic = { action, arg -> runOnUiThread { music.command(action, arg) } }
        HubBus.webMusicRefresh = { runOnUiThread { music.refresh() } }
        music.restore()
        HubBus.showUi = { wanted -> runOnUiThread { if (wanted != uiRootNow || !pageReady) loadUi(wanted) } }
        loadUi(HubBus.uiRoot ?: "")

        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            startHub()
        } else {
            requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), MIC_REQUEST)
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, results: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, results)
        if (requestCode == MIC_REQUEST) startHub()     // without the mic the hub still shows its screens
    }

    /** Show the screens from [wanted]: a folder of a live update, or "" for the ones inside the app. */
    private fun loadUi(wanted: String) {
        uiRootNow = wanted
        uiBase = if (wanted.isEmpty()) ASSET_ROOT else "file://" + wanted.trimEnd('/') + "/"
        pageReady = false
        web.loadUrl(uiBase + "index.html")
    }

    private fun startHub() {
        startForegroundService(Intent(this, HubService::class.java))
    }

    private fun deliver(json: String) {
        if (!pageReady) return
        web.evaluateJavascript("window.hub&&window.hub.receive(" + JSONObject.quote(json) + ")", null)
    }

    private fun toast(text: String): String =
        JSONObject().put("type", "toast").put("level", "error").put("text", text).toString()

    override fun onResume() {
        super.onResume()
        goImmersive()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) goImmersive()
    }

    @Suppress("DEPRECATION")
    private fun goImmersive() {
        window.decorView.systemUiVisibility = (
            View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY or View.SYSTEM_UI_FLAG_FULLSCREEN
                or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN or View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION)
    }

    @Deprecated("Deprecated in the framework; still the right hook at this API level")
    override fun onBackPressed() {
        // A kiosk screen: Back only steps back through, then out of, an open article.
        val article = readerWeb
        if (article != null) {
            if (article.canGoBack()) article.goBack() else closeReader()
        } else {
            music.back()
        }
    }

    override fun onDestroy() {
        HubBus.toScreen = null
        HubBus.openArticle = null
        HubBus.closeArticle = null
        HubBus.showUi = null
        HubBus.loadedRoot = null
        HubBus.webMusic = null
        HubBus.webMusicRefresh = null
        music.destroy()
        closeReader()
        pageReady = false
        web.destroy()
        super.onDestroy()
    }

    // -- Article reader -----------------------------------------------------------

    private fun dp(value: Int): Int = TypedValue.applyDimension(
        TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), resources.displayMetrics).toInt()

    private fun restartReaderTimeout() {
        handler.removeCallbacks(readerTimeout)
        handler.postDelayed(readerTimeout, READER_IDLE_MS)
    }

    /**
     * Show [url] full screen with a Close bar. The reader is a separate web
     * view with no bridge into the app: a news site's page can run its own
     * scripts but cannot reach the hub. Only https pages load.
     */
    @SuppressLint("SetJavaScriptEnabled", "ClickableViewAccessibility")
    private fun openReader(url: String, title: String) {
        if (!url.startsWith("https://")) return
        closeReader()

        val bar = LinearLayout(this)
        bar.orientation = LinearLayout.HORIZONTAL
        bar.gravity = Gravity.CENTER_VERTICAL
        bar.setBackgroundColor(Color.rgb(20, 20, 22))
        bar.setPadding(dp(20), 0, dp(8), 0)

        val heading = TextView(this)
        heading.text = title
        heading.setTextColor(Color.rgb(236, 233, 227))
        heading.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
        heading.maxLines = 1
        heading.ellipsize = TextUtils.TruncateAt.END
        bar.addView(heading, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))

        val close = TextView(this)
        close.text = "Close"
        close.setTextColor(Color.WHITE)
        close.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f)
        close.typeface = Typeface.DEFAULT_BOLD
        close.gravity = Gravity.CENTER
        close.setPadding(dp(24), 0, dp(24), 0)
        close.setOnClickListener { closeReader() }
        bar.addView(close, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(56)))

        val progress = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal)
        progress.max = 100

        val page = WebView(this)
        page.setBackgroundColor(Color.WHITE)
        val settings = page.settings
        settings.javaScriptEnabled = true           // most news sites show nothing without it
        settings.domStorageEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.setSupportMultipleWindows(false)
        settings.javaScriptCanOpenWindowsAutomatically = false
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        settings.setGeolocationEnabled(false)
        settings.saveFormData = false
        settings.mediaPlaybackRequiresUserGesture = true
        settings.builtInZoomControls = true
        settings.displayZoomControls = false
        settings.textZoom = 115
        page.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                request.url.scheme != "https"       // no app links, no file or intent addresses

            override fun onPageFinished(view: WebView, url: String) {
                if (url.startsWith("https://") && readerSites.size < 40) readerSites.add(url)
            }
        }
        page.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int) {
                progress.progress = newProgress
                progress.visibility = if (newProgress >= 100) View.INVISIBLE else View.VISIBLE
            }
        }
        page.setDownloadListener { _, _, _, _, _ -> }      // nothing is downloaded
        page.setOnTouchListener { _, _ ->
            restartReaderTimeout()
            false
        }

        val column = LinearLayout(this)
        column.orientation = LinearLayout.VERTICAL
        column.setBackgroundColor(Color.WHITE)
        column.isClickable = true                           // taps do not fall through to the dashboard
        column.addView(bar, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(56)))
        column.addView(progress, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(3)))
        column.addView(page, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        root.addView(column, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))

        reader = column
        readerWeb = page
        restartReaderTimeout()
        page.loadUrl(url)
    }

    private fun closeReader() {
        handler.removeCallbacks(readerTimeout)
        val column = reader ?: return
        val page = readerWeb
        reader = null
        readerWeb = null
        root.removeView(column)
        if (page != null) {
            page.stopLoading()
            page.loadUrl("about:blank")
            column.removeView(page)
            page.destroy()
        }
        // The next person at the counter starts clean: what the article's pages stored is
        // removed. Only theirs: the music player's sign-in lives in the same store.
        forgetSites(readerSites.toList())
        readerSites.clear()
        goImmersive()
        HubBus.command("{\"cmd\":\"article_closed\"}")      // the core tracks what is on screen
    }

    private fun forgetSites(urls: List<String>) {
        val cookies = CookieManager.getInstance()
        for (address in urls) {
            val uri = android.net.Uri.parse(address)
            val host = uri.host ?: continue
            if (host == "apple.com" || host.endsWith(".apple.com")) continue
            WebStorage.getInstance().deleteOrigin("https://$host")
            val parts = host.split('.')
            val domains = (0..maxOf(0, parts.size - 2)).map { parts.drop(it).joinToString(".") }
            for (pair in (cookies.getCookie(address) ?: "").split(';')) {
                val name = pair.substringBefore('=').trim()
                if (name.isEmpty()) continue
                for (domain in domains) {
                    cookies.setCookie("https://$domain", "$name=; Max-Age=0; Path=/; Domain=$domain")
                    cookies.setCookie("https://$domain", "$name=; Max-Age=0; Path=/")
                }
            }
        }
        cookies.flush()
    }

    class JsBridge {
        @JavascriptInterface
        fun send(json: String) = HubBus.command(json)
    }

    companion object {
        private const val ASSET_ROOT = "file:///android_asset/ui/"
        private const val MIC_REQUEST = 7
        private const val CAMERA_REQUEST = 8
        private const val READER_IDLE_MS = 10 * 60 * 1000L     // back to the dashboard if left open
    }
}
