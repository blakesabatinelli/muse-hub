package home.musehub

/**
 * The seam between the always-running service and the screen, which comes
 * and goes. The service publishes core messages; the activity, while it
 * exists, renders them and sends commands back.
 */
object HubBus {
    /** Set by the activity while its WebView is alive. Called on any thread. */
    @Volatile var toScreen: ((String) -> Unit)? = null

    /** Set by the service once the core is running. Called on any thread. */
    @Volatile var toCore: ((String) -> Unit)? = null

    /** Set by the activity: open an article in the reader, or close it. Called on any thread. */
    @Volatile var openArticle: ((url: String, title: String) -> Unit)? = null
    @Volatile var closeArticle: (() -> Unit)? = null

    /**
     * The Apple Music web player, which lives in the activity. The activity
     * sets [webMusic] (action, argument) and [webMusicRefresh]; the music
     * remote sets [webMusicState] to hear what the player is doing.
     */
    /** The camera was wanted but the app is not allowed to use it: ask the person at the tablet. */
    @Volatile var askForCamera: (() -> Unit)? = null
    @Volatile var webMusic: ((action: String, arg: String) -> Unit)? = null
    @Volatile var webMusicRefresh: (() -> Unit)? = null
    @Volatile var webMusicState: ((String) -> Unit)? = null

    /**
     * Live updates (docs/PROTOCOL.md). [uiRoot] is the folder the screens should come from, "" for the
     * ones inside the app, null until the loader has started; [loadedRoot] is where the page on screen
     * came from. The activity sets [showUi]; the service sets [uiReady], which tells the loader a page
     * from the right place is up.
     */
    @Volatile var uiRoot: String? = null
    @Volatile var loadedRoot: String? = null
    @Volatile var showUi: ((String) -> Unit)? = null
    @Volatile var uiReady: (() -> Unit)? = null

    /** Shown by the screen when the core could not start at all. */
    @Volatile var fatal: String? = null

    fun publish(json: String) {
        toScreen?.invoke(json)
    }

    fun command(json: String) {
        toCore?.invoke(json)
    }
}
