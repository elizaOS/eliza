/**
 * Native Android half of `ElizaSurfaceManager` (#15245): layers one [WebView]
 * per Browser tab above the Capacitor host webview, each with a platform-managed
 * out-of-app renderer and its OWN storage partition. A computed outer clip
 * follows the rounded React host while independent rounded occlusion holes
 * expose host-rendered chrome without resizing or hiding the live page.
 *
 * Isolation maps onto two androidx.webkit primitives. Renderer: the WebView
 * renderer runs out-of-process by platform default on API 26+; Android may
 * reuse that sandboxed process across sibling WebViews, so `isolated` means
 * isolated from the app/host renderer rather than a guaranteed per-tab process.
 * The surface fails fast if even that platform boundary is unavailable.
 * Storage: an `isolated` surface gets its own multi-profile [androidx.webkit
 * Profile][ProfileStore] (cookies/localStorage/IndexedDB partitioned); a
 * `shared` surface uses the default profile. There is NO silent degrade — if the
 * system WebView is too old for multi-profile, `createSurface` rejects, because a
 * surface that quietly shares the default store is the exact leak this closes.
 * Android keeps a loaded profile in use after its WebView is destroyed, so a
 * retired profile is never reused: its cookies and storage are cleared at once,
 * deletion is retried until Android releases it, and anything left is purged
 * at the next process start. A `profileKey` selects one persistent profile per
 * owner and key instead, kept until `purgeProfiles` ([BrowserProfilePolicy]).
 *
 * A website never acts for the person through this layer: JavaScript dialogs,
 * new windows, file inputs, downloads, camera, microphone and location requests,
 * other-app links and sign-in pages that refuse embedded WebViews are reported to
 * the host as events ([BrowserPageHandoffs], [BrowserSurfaceRequests]); nothing is
 * accepted, opened or started by itself, and a certificate error is never passed.
 * A crashed or killed page renderer closes only its surface (`surfaceCrashed`),
 * never the host activity.
 */
// spec/os/browser/surface/lifecycle.md, "Story: Let the page take input only where and when I can see it"; spec/os/index.md, "Protected sign-in opens in a new temporary browser profile"
package ai.eliza.plugins.browsersurface

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Canvas
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Rect
import android.net.Uri
import android.net.http.SslError
import android.os.Handler
import android.os.Looper
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Region
import android.os.Build
import android.security.NetworkSecurityPolicy
import android.util.Log
import android.util.SparseArray
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.ViewStructure
import android.view.ViewTreeObserver
import android.view.autofill.AutofillManager
import android.view.autofill.AutofillValue
import android.webkit.CookieManager
import android.webkit.GeolocationPermissions
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.SafeBrowsingResponse
import android.webkit.SslErrorHandler
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceError
import android.webkit.WebResourceResponse
import android.widget.FrameLayout
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.browser.customtabs.CustomTabsIntent
import androidx.browser.customtabs.CustomTabsService
import androidx.core.content.ContextCompat
import androidx.core.os.HandlerCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.Lifecycle
import androidx.webkit.Profile
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import java.io.ByteArrayInputStream
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.atomic.AtomicReference
import org.json.JSONArray
import org.json.JSONObject

internal data class NativeOwnerIdentity(
    val owner: String,
    val session: String,
    val epoch: Long,
)

internal class ActiveOwnerRegistry {
    private data class Lease(val session: String, val epoch: Long)

    private val leases = HashMap<String, Lease>()

    fun claim(identity: NativeOwnerIdentity): Boolean {
        val current = leases[identity.owner]
        if (
            current != null &&
            (identity.epoch < current.epoch ||
                (identity.epoch == current.epoch && identity.session != current.session))
        ) {
            return false
        }
        if (current == null || identity.epoch > current.epoch) {
            leases[identity.owner] = Lease(identity.session, identity.epoch)
        }
        return true
    }

    fun isActive(identity: NativeOwnerIdentity): Boolean {
        val current = leases[identity.owner] ?: return false
        return current.session == identity.session && current.epoch == identity.epoch
    }
}

internal fun supportsIsolatedRenderer(
    apiLevel: Int,
    rendererFeatureSupported: Boolean,
    rendererHandlePresent: Boolean,
): Boolean =
    apiLevel >= Build.VERSION_CODES.O && rendererFeatureSupported && rendererHandlePresent

internal fun supportsIsolatedStorage(multiProfileFeatureSupported: Boolean): Boolean =
    multiProfileFeatureSupported

@CapacitorPlugin(name = "ElizaSurfaceManager")
class ElizaSurfaceManagerPlugin : Plugin() {
    private var helperEntry: BrowserHelperEntry? = null
    private fun entry(): BrowserHelperEntry = helperEntry ?: BrowserHelperEntry(activity, bridge.webView,
        { notifyListeners("browserHelperReturned", JSObject().apply { put("presentation", "full-screen") }) },
        { notifyListeners("browserHelperReturnFailed", JSObject().apply { put("code", "BROWSER_ENTRY_UNAVAILABLE") }) },
        {
            notifyListeners("browserHelperWindowClosed", JSObject().apply { put("reason", "permission-revoked") })
            dockScope.launch {
                try { BrowserDockController.setVisible(activity, true) }
                catch (error: kotlinx.coroutines.CancellationException) { throw error }
                catch (error: RuntimeException) {
                    // error-policy:J1 A changed split cannot be recreated by replaying navigation.
                    notifyListeners("browserHelperReturnFailed", JSObject().apply { put("code", "BROWSER_DOCK_RESTORE_UNAVAILABLE") })
                }
            }
        }
    ).also { helperEntry = it }

    @PluginMethod
    fun getBrowserHelperEntryState(call: PluginCall) {
        activity.runOnUiThread { call.resolve(entry().state()) }
    }

    @PluginMethod
    fun requestBrowserHelperEntryPermission(call: PluginCall) {
        activity.runOnUiThread {
            try {
                activity.startActivity(android.content.Intent(android.provider.Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    android.net.Uri.parse("package:" + activity.packageName)))
                call.resolve(JSObject().apply { put("status", "dispatched") })
            } catch (error: android.content.ActivityNotFoundException) {
                // error-policy:J1 Managed devices may omit the permission screen.
                call.reject("Android overlay settings are unavailable.", "BROWSER_ENTRY_SETTINGS_UNAVAILABLE", error)
            }
        }
    }

    @PluginMethod
    fun hideBrowserDockWithEntry(call: PluginCall) {
        val label = call.getString("label") ?: "Helper"
        val description = call.getString("description") ?: "Return to helper"
        dockScope.launch {
            try {
                val control = entry()
                control.showEntry(label, description)
                BrowserDockController.setVisible(activity, false)
                control.removeFullScreen()
                call.resolve(JSObject().apply { put("status", "requested") })
            } catch (error: kotlinx.coroutines.CancellationException) {
                throw error
            } catch (error: RuntimeException) {
                // error-policy:J1 Never hide the host when a return control cannot be installed.
                helperEntry?.removeEntry()
                call.reject("The helper could not be hidden with a return control.",
                    (error as? BrowserLaunchException)?.code ?: "BROWSER_ENTRY_UNAVAILABLE", error)
            }
        }
    }

    @PluginMethod
    fun restoreBrowserDockFromEntry(call: PluginCall) {
        dockScope.launch {
            try {
                BrowserDockController.setVisible(activity, true)
                helperEntry?.removeFullScreen()
                helperEntry?.removeEntry()
                call.resolve(JSObject().apply { put("status", "requested") })
            } catch (error: kotlinx.coroutines.CancellationException) {
                throw error
            } catch (error: RuntimeException) {
                // error-policy:J1 Leave full-screen help visible if its browser split cannot return.
                call.reject("The browser split could not be restored.",
                    (error as? BrowserLaunchException)?.code ?: "BROWSER_DOCK_RESIZE_UNAVAILABLE", error)
            }
        }
    }

    private var protectedSurfaceGeneration = 0L
    private val dockScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    override fun handleOnResume() {
        super.handleOnResume()
        helperEntry?.reconcilePermission()
        surfaces.values.forEach { it.login?.fields?.retry() }
    }

    override fun handleOnPause() {
        surfaces.values.forEach {
            it.historyObservation = null
            it.control?.interrupt("The browser host was paused")
        }
        super.handleOnPause()
    }

    override fun handleOnDestroy() {
        keyboardListener?.let { activity.window.decorView.viewTreeObserver.removeOnGlobalLayoutListener(it) }
        keyboardListener = null
        surfaces.toMap().forEach { (id, surface) -> disposeSurface(id, surface) }
        surfaces.clear()
        filePicker?.unregister()
        filePicker = null
        openBrowsers.forEach { it.unregister() }
        openBrowsers.clear()
        // Their requests were denied with their surfaces above.
        generateSequence { androidPermissionAsks.removeFirstOrNull() }.forEach(::finishSitePermission)
        androidPermissionPrompt?.unregister()
        androidPermissionPrompt = null
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) downloads?.destroy()
        downloads = null
        inputRouter?.let { (it.parent as? ViewGroup)?.removeView(it) }
        inputRouter = null
        dockScope.cancel()
        helperEntry?.destroy()
        helperEntry = null
        BrowserDockController.release(activity)
        super.handleOnDestroy()
    }

    @PluginMethod
    fun setBrowserDockVisible(call: PluginCall) {
        val visible = call.getBoolean("visible") ?: run { call.reject("Visibility is required.", "BROWSER_DOCK_VISIBILITY_INVALID"); return }
        dockScope.launch {
            try {
                BrowserDockController.setVisible(activity, visible)
                call.resolve(JSObject().apply { put("status", "requested") })
            } catch (error: BrowserLaunchException) {
                // error-policy:J1 Unsupported or changed sessions must not navigate as a fallback.
                call.reject(error.message, error.code, error)
            } catch (error: UnsupportedOperationException) {
                // error-policy:J1 Runtime extension support may differ from advertised capability.
                call.reject("Android cannot resize this split.", "BROWSER_DOCK_RESIZE_UNAVAILABLE", error)
            } catch (error: SecurityException) {
                // error-policy:J1 Keep Android's cross-application window boundary intact.
                call.reject("Android denied resizing this split.", "BROWSER_DOCK_RESIZE_DENIED", error)
            }
        }
    }

    @PluginMethod
    fun getBrowserDockState(call: PluginCall) {
        activity.runOnUiThread { call.resolve(BrowserDockController.state(activity)) }
    }

    @PluginMethod
    fun openDockedBrowser(call: PluginCall) {
        val url = call.getString("url") ?: run { call.reject("URL is required.", "BROWSER_URL_INVALID"); return }
        val width = call.getInt("panelWidthDp", 400) ?: 400
        activity.runOnUiThread {
            try {
                BrowserDockController.open(activity, url, width)
                helperEntry?.release()
                notifyListeners("browserHelperWindowClosed", JSObject().apply { put("reason", "website-opened") })
                call.resolve(JSObject().apply { put("packageName", ChromiumBrowserLauncher.PACKAGE_NAME); put("status", "dispatched") })
            } catch (error: BrowserLaunchException) {
                // error-policy:J1 Host support, identity or size can prevent docking.
                call.reject(error.message, error.code, error)
            } catch (error: android.content.ActivityNotFoundException) {
                // error-policy:J1 Installation can change between validation and dispatch.
                call.reject("Chromium is unavailable.", "BROWSER_UNAVAILABLE", error)
            } catch (error: SecurityException) {
                // error-policy:J1 Never broaden permissions to force a dock.
                call.reject("Android prevented browser docking.", "BROWSER_LAUNCH_DENIED", error)
            }
        }
    }

    @PluginMethod
    fun presentBrowser(call: PluginCall) {
        activity.runOnUiThread {
            try {
                BrowserDockController.present(activity)
                call.resolve(JSObject().apply { put("packageName", ChromiumBrowserLauncher.PACKAGE_NAME) })
            } catch (error: BrowserLaunchException) {
                // error-policy:J1 Presentation is denied when provisioned identity is unavailable.
                call.reject(error.message, error.code, error)
            } catch (error: android.content.ActivityNotFoundException) {
                // error-policy:J1 The verified activity may disappear before dispatch.
                call.reject("Chromium is unavailable.", "BROWSER_UNAVAILABLE", error)
            } catch (error: SecurityException) {
                // error-policy:J1 Never broaden permissions to force foreground presentation.
                call.reject("Android prevented browser presentation.", "BROWSER_LAUNCH_DENIED", error)
            }
        }
    }

    @PluginMethod
    fun openBrowser(call: PluginCall) {
        val url = call.getString("url") ?: run {
            call.reject("openBrowser requires a website address", "INVALID_BROWSER_URL")
            return
        }
        activity.runOnUiThread {
            try {
                ChromiumBrowserLauncher.launch(activity, url)
                call.resolve(JSObject().apply {
                    put("packageName", ChromiumBrowserLauncher.PACKAGE_NAME)
                    put("engine", "chromium")
                    put("surface", "custom-tab")
                })
            } catch (error: BrowserLaunchException) {
                // error-policy:J1 Native dispatch failures become explicit bridge errors.
                call.reject(error.message, error.code, error)
            } catch (error: android.content.ActivityNotFoundException) {
                // error-policy:J1 The provider may disappear between resolution and launch.
                call.reject("Chromium is unavailable. Repair the system browser and try again.", "BROWSER_UNAVAILABLE", error)
            } catch (error: SecurityException) {
                // error-policy:J1 Android policy may forbid the selected browser activity.
                call.reject("Android prevented Chromium from opening this website.", "BROWSER_LAUNCH_DENIED", error)
            }
        }
    }

    private companion object {
        const val TAG = "ElizaSurfaceManager"
        const val PROFILE_PREFS = "eliza_browser_surface_profiles"
        const val DOWNLOAD_PREFS = "eliza_browser_surface_downloads"
        const val SIDE_SHEET_BREAKPOINT_DP = 600
        const val WINDOW_ADDRESS_MS = 1_000L
        const val WINDOW_HELD_MS = 10_000L
        val WINDOW_POLICY = listOf("process", "storage", "profileKey", "layer", "interceptNavigation", "answersRequests", "loginFields",
            "childWindows", "purpose")
    }

    /** A page's file input, waiting for `answerFileChooser`. */
    private class HeldFileChooser(
        val callback: ValueCallback<Array<Uri>>,
        val acceptTypes: List<String>,
        val multiple: Boolean,
    )

    /**
     * A top-level page's camera, microphone or location request, waiting for `answerSitePermission`.
     * [source] is WebView's own request object, which names it when the page withdraws it.
     */
    private class HeldSitePermission(
        val source: Any,
        val origin: String,
        val kinds: List<String>,
        val answer: (Set<String>) -> Unit,
    )

    /**
     * A granted site permission request waiting on Android's own runtime permission dialog.
     * [androidAnswered] is set once Android answered the dialog; an empty answer means Android
     * showed nothing (another permission request was in progress), so it never refused.
     */
    private class AndroidPermissionAsk(val call: PluginCall, val id: String, val surface: Surface, val requestId: String) {
        var androidAnswered = false
    }

    /** A download the page asked for, waiting for `saveDownload`; its address never leaves native code again. */
    private class HeldDownload(
        val url: String,
        val download: BrowserPageHandoffs.Download,
        val userAgent: String?,
        val pageOrigin: String?,
    )

    /** A page's fullscreen view (usually video), shown above the host until Back or the page ends it. */
    private class Fullscreen(
        val id: String,
        val surface: Surface,
        val frame: FrameLayout,
        val callback: WebChromeClient.CustomViewCallback,
        val back: OnBackPressedCallback,
        /** The host's system bars before fullscreen, restored after it. */
        val bars: SystemBars,
    )

    private class SystemBars(val behavior: Int, val status: Boolean, val navigation: Boolean)

    private data class HostOuterClip(
        val x: Double,
        val y: Double,
        val width: Double,
        val height: Double,
        val topLeftRadius: Double,
        val topRightRadius: Double,
        val bottomRightRadius: Double,
        val bottomLeftRadius: Double,
    )

    private data class HostOcclusionRect(
        val x: Double,
        val y: Double,
        val width: Double,
        val height: Double,
        val cornerRadius: Double,
    )

    private data class SurfacePolicy(
        val process: String,
        val storage: String,
        val profileKey: String?,
        val layer: SurfaceLayer,
        /** Cross-origin main-frame navigations wait for the host (BrowserNavigationPolicy). */
        val interceptNavigation: Boolean,
        /**
         * The owner answers this surface's page dialogs, file inputs and site permission requests
         * (`answersRequests`), so they wait for it; any other surface's are dismissed at once.
         */
        val answersRequests: Boolean,
        val loginFields: Boolean,
        val childWindows: Boolean,
        val manualSignIn: Boolean,
    )

    private class SurfaceName(var id: String)

    // spec/os/browser/surface/pageRequests.md, "Story: Open a window the page asks for, and come back from it"
    private class OpenedWindow(var opener: Surface?) {
        @Volatile
        var held = true
        var reported = false
        var loading: String? = null
        var asked: (() -> Unit)? = null
        var started = false
        var file: (() -> Unit)? = null
    }

    private class SurfaceRefusal(override val message: String, val code: String?, override val cause: Exception?) : Exception(message, cause)

    private class SiteLogin(val fields: BrowserLoginFields, var committedUrl: String? = null)

    // spec/os/browser/surface/lifecycle.md, "A saved login is offered only on the shown, running page the engine committed over https"
    private class AttestedLoginWebView(context: Context) : WebView(context) {
        override fun onProvideAutofillStructure(structure: ViewStructure, flags: Int) {
            structure.setChildCount(0)
        }

        override fun onProvideAutofillVirtualStructure(structure: ViewStructure, flags: Int) {
            structure.setChildCount(0)
        }

        override fun autofill(values: SparseArray<AutofillValue>) = Unit
    }

    private data class Surface(
        val name: SurfaceName,
        val container: OccludingSurfaceLayout,
        val webView: WebView,
        val policy: SurfacePolicy,
        val owner: String,
        val session: String,
        val epoch: Long,
        val profileName: String?,
        val window: OpenedWindow? = null,
        val effects: BrowserEffectWatch,
        var foregrounded: Boolean = false,
        var control: SurfaceControlChannel? = null,
        var login: SiteLogin? = null,
        var disposed: Boolean = false,
        var pageRevision: Long = 0,
        var historyObservation: HistoryObservation? = null,
        var pageError: String? = null,
        var failedUrl: String? = null,
        var x: Double = 0.0,
        var y: Double = 0.0,
        var outerClip: HostOuterClip? = null,
        var occlusions: List<HostOcclusionRect> = emptyList(),
        /** Page dialogs waiting for the host's answer; dismissed whenever nobody can answer. */
        val dialogs: BrowserPageHandoffs.Dialogs<JsResult> = BrowserPageHandoffs.Dialogs(),
        /** The one other-app link the page asked for with a tap; `openExternalLink` may open only it. */
        var pendingExternalLink: String? = null,
        /** Main-frame requests WebView sends without asking shouldOverrideUrlLoading (POST, history). */
        val gate: BrowserMainFrameGate = BrowserMainFrameGate(),
        /** Set by pauseSurface: WebView.onPause() was called and onResume() not yet. */
        var paused: Boolean = false,
        /** File input, site permissions and the last download, waiting for the host. */
        val holds: SurfaceHolds<HeldFileChooser, HeldSitePermission, HeldDownload> = SurfaceHolds(),
        /** The website whose sign-in page was refused (request id to address); `openIdentityProvider` may open only it. */
        var pendingIdentityProvider: Pair<String, String?>? = null,
        /** The main-frame address a certificate error blocked, until the page moves on. */
        var securityBlocked: String? = null,
        /** Density-independent pixels per CSS pixel ([BrowserSurfaceRequests.pageScale]). */
        var pageScale: Double = 1.0,
        val hostSaves: MutableSet<Runnable> = mutableSetOf(),
        var flaggedUnsafe: Boolean = false,
        var insecureOnly: InsecureOnly? = null,
        var movedTooOften: String? = null,
        val upgrades: SecureUpgrades = SecureUpgrades(),
        var upgrading: Pair<String, String>? = null,
        var askedUrl: String? = null,
        var requestedUrl: String? = null,
        var leaveDialog: String? = null,
        var blockRetried: Boolean = false,
        val mainRequest: AtomicReference<String?> = AtomicReference(),
        var muted: Boolean = false,
    )

    private data class InsecureOnly(val address: String, val secure: String?)

    private data class HistoryObservation(
        val reference: String,
        val revision: Long,
        val index: Int,
        val urls: List<Pair<String?, String?>>,
        val expiresAt: Long,
    )

    private fun historyUrls(view: WebView): List<Pair<String?, String?>> {
        val history = view.copyBackForwardList()
        return (0 until history.size).map {
            history.getItemAtIndex(it).let { entry -> entry.url to entry.originalUrl }
        }
    }

    private fun blockedAddress(surface: Surface): String? =
        surface.securityBlocked?.takeIf { surface.insecureOnly == null && (surface.movedTooOften ?: it) == it }

    private fun pageFailure(surface: Surface): String? =
        BrowserSurfaceRequests.pageFailure(if (surface.movedTooOften == null) surface.pageError else BrowserSurfaceRequests.MOVED_TOO_OFTEN,
            blockedAddress(surface), surface.flaggedUnsafe, surface.insecureOnly != null)

    private fun historyReady(surface: Surface): Boolean =
        !surface.disposed && surface.foregrounded && !surface.paused && pageFailure(surface) == null &&
        surface.webView.progress == 100 &&
        activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)

    private val surfaces = HashMap<String, Surface>()
    private var filePicker: ActivityResultLauncher<Intent>? = null
    /** The surface and file request the open system picker answers. */
    private var pickerFor: Pair<Surface, String>? = null
    private val openBrowsers = HashSet<ActivityResultLauncher<Intent>>()
    private var browserSerial = 0L
    private var androidPermissionPrompt: ActivityResultLauncher<Array<String>>? = null
    /** Granted requests in answer order; the first one's Android dialog is up. */
    private val androidPermissionAsks = ArrayDeque<AndroidPermissionAsk>()
    private var fullscreen: Fullscreen? = null
    private var downloads: BrowserDownloads? = null
    private var inputRouter: BelowHostInputRouter? = null
    private var keyboardListener: ViewTreeObserver.OnGlobalLayoutListener? = null
    private var keyboardVisible = false
    private val activeOwners = ActiveOwnerRegistry()
    private val retiredProfiles = HashSet<String>()
    private val profileProcessNonce = UUID.randomUUID().toString()
    private var profileSerial = 0L
    private val pageReader by lazy {
        context.assets.open("read-page.js").bufferedReader().use { it.readText() }
    }
    private val pageControl by lazy {
        context.assets.open("control-channel.js").bufferedReader().use { it.readText() }
    }
    private val mainHandler by lazy { Handler(Looper.getMainLooper()) }
    /** Last use of each keyed profile ("used:<name>") and purges still to finish ("purge:<name>"). */
    private val profilePrefs by lazy { context.getSharedPreferences(PROFILE_PREFS, Context.MODE_PRIVATE) }

    override fun load() {
        super.load()
        filePicker = activity.activityResultRegistry.register(
            "eliza-surface-file-chooser", ActivityResultContracts.StartActivityForResult(),
        ) { result ->
            val (surface, requestId) = pickerFor ?: return@register
            pickerFor = null
            // A chooser the page navigated, hid or closed away from was already answered with nothing.
            val held = surface.holds.takeFile(requestId) ?: return@register
            val picked = LinkedHashSet<Uri>()
            result.data?.data?.let(picked::add)
            result.data?.clipData?.let { clip -> for (i in 0 until clip.itemCount) clip.getItemAt(i).uri?.let(picked::add) }
            val ok = result.resultCode == Activity.RESULT_OK &&
                BrowserSurfaceRequests.pickedFiles(picked.map { it.scheme }, held.multiple)
            held.callback.onReceiveValue(if (ok) picked.toTypedArray() else null)
        }
        androidPermissionPrompt = activity.activityResultRegistry.register(
            "eliza-surface-site-permission", ActivityResultContracts.RequestMultiplePermissions(),
        ) { result ->
            androidPermissionAsks.removeFirstOrNull()?.let {
                it.androidAnswered = result.isNotEmpty()
                finishSitePermission(it)
            }
            askAndroidNext()
        }
        // Observe the root insets instead of installing an insets listener, which would
        // replace the host's own. The host moves its controls above the keyboard.
        activity.runOnUiThread {
            val decor = activity.window.decorView
            keyboardListener = ViewTreeObserver.OnGlobalLayoutListener {
                val insets = ViewCompat.getRootWindowInsets(decor) ?: return@OnGlobalLayoutListener
                val visible = insets.isVisible(WindowInsetsCompat.Type.ime())
                if (visible == keyboardVisible) return@OnGlobalLayoutListener
                keyboardVisible = visible
                val height = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom / density()
                notifyListeners("keyboardChanged", JSObject().apply {
                    put("visible", visible)
                    put("height", if (visible) height.toDouble() else 0.0)
                })
            }.also { decor.viewTreeObserver.addOnGlobalLayoutListener(it) }
        }
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) return
        val store = ProfileStore.getInstance()
        for (name in store.allProfileNames) {
            val purge = BrowserProfilePolicy.ephemeral(name) ||
                (BrowserProfilePolicy.keyed(name) && profilePrefs.getBoolean("purge:$name", false))
            if (!purge) continue
            try {
                store.deleteProfile(name)
                profilePrefs.edit().remove("purge:$name").apply()
            } catch (error: RuntimeException) {
                Log.w(TAG, "Could not purge retired Browser profile", error)
            }
        }
    }

    private fun density(): Float = activity.resources.displayMetrics.density

    private fun requireIdentity(call: PluginCall, operation: String): NativeOwnerIdentity? {
        val owner = call.getString("owner")
        val session = call.getString("session")
        // JSON encodes small JavaScript integers as Integer, while Capacitor's
        // getLong accepts only Long. Validate the numeric boundary explicitly.
        val number = call.data.opt("epoch") as? Number
        val numericEpoch = number?.toDouble()
        val epoch = if (numericEpoch != null && numericEpoch.isFinite() &&
            numericEpoch >= 1.0 && numericEpoch <= 9_007_199_254_740_991.0 &&
            numericEpoch == kotlin.math.floor(numericEpoch)) numericEpoch.toLong() else null
        if (owner.isNullOrBlank() || session.isNullOrBlank() || epoch == null || epoch <= 0L) {
            call.reject("$operation requires owner, session, and a positive epoch")
            return null
        }
        return NativeOwnerIdentity(owner, session, epoch)
    }

    private fun requireActiveIdentity(call: PluginCall, operation: String): NativeOwnerIdentity? {
        val identity = requireIdentity(call, operation) ?: return null
        if (!activeOwners.isActive(identity)) {
            call.reject("$operation rejected a retired or unclaimed renderer session")
            return null
        }
        return identity
    }

    private fun ownedSurface(
        call: PluginCall,
        id: String,
        identity: NativeOwnerIdentity,
        operation: String,
    ): Surface? {
        val surface = surfaces[id]
        if (surface == null || surface.window?.held == true) {
            call.reject("no surface $id")
            return null
        }
        if (surface.disposed) {
            call.reject("$operation cannot use surface $id while native teardown is incomplete")
            return null
        }
        if (
            surface.owner != identity.owner ||
            surface.session != identity.session ||
            surface.epoch != identity.epoch
        ) {
            call.reject("$operation cannot mutate surface $id owned by another renderer session")
            return null
        }
        return surface
    }

    private fun controlledSurface(
        call: PluginCall,
        id: String,
        identity: NativeOwnerIdentity,
        operation: String,
    ): Surface? {
        val surface = ownedSurface(call, id, identity, operation) ?: return null
        if (surface.policy.manualSignIn) {
            call.reject("Unavailable in a protected sign-in surface", "PROTECTED_SURFACE")
            return null
        }
        return surface
    }

    private fun digest(value: String): String = MessageDigest
        .getInstance("SHA-256")
        .digest(value.toByteArray(Charsets.UTF_8))
        .joinToString("") { byte -> "%02x".format(byte) }

    private fun profileName(owner: String, session: String, epoch: Long, id: String): String {
        profileSerial += 1
        return "${BrowserProfilePolicy.EPHEMERAL_PREFIX}${digest("$profileProcessNonce\u0000$owner\u0000$session\u0000$epoch\u0000$id\u0000$profileSerial").take(48)}"
    }

    /** The same owner and key always name the same profile; the key itself is never stored. */
    private fun keyedProfileName(owner: String, key: String): String =
        "${BrowserProfilePolicy.KEYED_PREFIX}${digest("keyed\u0000$owner\u0000$key").take(48)}"

    private fun touchProfile(name: String) {
        profilePrefs.edit().putLong("used:$name", System.currentTimeMillis()).apply()
    }

    /**
     * Signs the profile out of every website now; the directory goes once Android releases it.
     * `done` gets true when no cookie remains in the profile (or the profile is gone).
     */
    private fun clearProfileData(name: String, done: ((Boolean) -> Unit)? = null) {
        val profile = try {
            ProfileStore.getInstance().getProfile(name)
        } catch (error: RuntimeException) {
            // error-policy:J1 A profile that cannot be opened is left to the start-up purge.
            Log.w(TAG, "Could not open a Browser profile to clear it", error)
            done?.invoke(false)
            return
        }
        if (profile == null) {
            done?.invoke(true)
            return
        }
        profile.webStorage.deleteAllData()
        profile.geolocationPermissions.clearAll()
        profile.cookieManager.removeAllCookies {
            profile.cookieManager.flush()
            done?.invoke(profileClean(name, profile))
        }
    }

    /** No cookie remains. A profile deleted in the meantime holds none. */
    private fun profileClean(name: String, profile: Profile): Boolean = try {
        !profile.cookieManager.hasCookies()
    } catch (error: RuntimeException) {
        !ProfileStore.getInstance().allProfileNames.contains(name)
    }

    private fun retireProfile(name: String, done: ((Boolean) -> Unit)? = null) {
        retiredProfiles.add(name)
        clearProfileData(name, done)
        deleteWhenReleased(name, 0)
    }

    private fun deleteWhenReleased(name: String, attempt: Int) {
        mainHandler.postDelayed({
            // A keyed profile opened again since its purge is in use and already empty.
            if (surfaces.values.any { it.profileName == name && !it.disposed }) return@postDelayed
            val deleted = try {
                ProfileStore.getInstance().deleteProfile(name)
                true
            } catch (error: IllegalStateException) {
                false // Android has not released it yet.
            } catch (error: RuntimeException) {
                // error-policy:J1 Left for the start-up purge; its data is already cleared.
                Log.w(TAG, "Could not delete a retired Browser profile", error)
                return@postDelayed
            }
            if (deleted) {
                retiredProfiles.remove(name)
                profilePrefs.edit().remove("purge:$name").remove("used:$name").apply()
            } else if (attempt + 1 < BrowserProfilePolicy.DELETE_RETRY_MS.size) {
                deleteWhenReleased(name, attempt + 1)
            }
        }, BrowserProfilePolicy.DELETE_RETRY_MS[attempt])
    }

    /** Ephemeral profiles go now; keyed ones stay for the next opening. */
    private fun releaseProfile(surface: Surface) {
        val name = surface.profileName ?: return
        if (surface.policy.profileKey == null) retireProfile(name) else touchProfile(name)
    }

    private fun purgeKeyedProfile(name: String, done: ((Boolean) -> Unit)? = null) {
        profilePrefs.edit().putBoolean("purge:$name", true).remove("used:$name").apply()
        retireProfile(name, done)
    }

    /** Closes every surface on the profile, telling the host for each live one. */
    private fun closeProfileSurfaces(name: String) {
        for ((id, surface) in surfaces.entries.filter { it.value.profileName == name }) {
            val live = isLive(surface)
            closePage(id, surface, "The website sign-ins were removed")
            surfaces.remove(id)
            if (live) notifyListeners("surfaceClosed", surfaceEvent(id, surface).apply { put("reason", "profile-purged") })
        }
    }

    private fun isLive(surface: Surface): Boolean =
        !surface.disposed && surface.window?.held != true &&
            activeOwners.isActive(NativeOwnerIdentity(surface.owner, surface.session, surface.epoch))

    private fun loginSnapshot(page: Surface): BrowserFieldOrigin.TabSnapshot {
        val webView = page.webView
        val surface = page.takeIf { surfaces[it.name.id] === it && isLive(it) }
        val login = surface?.login
        val state = BrowserAutofillEligibility.TabState().apply {
            paused = surface?.paused != false || !activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
            closed = login == null
            selected = surface?.foregrounded == true
            shown = webView.isShown
            committed = login?.committedUrl != null
            loading = webView.progress < 100
            overlay = fullscreen != null
            loadError = surface?.let(::pageFailure).orEmpty()
            documentUrl = login?.committedUrl.orEmpty()
            engineUrl = webView.url.orEmpty()
        }
        return BrowserFieldOrigin.TabSnapshot().apply {
            supported = login != null
            this.state = state
            navigation = surface?.pageRevision ?: 0L
        }
    }

    private fun revokeLogin(surface: Surface) {
        val login = surface.login ?: return
        login.fields.revoke(true)
        if (surface.foregrounded) activity.getSystemService(AutofillManager::class.java)?.cancel()
    }

    private fun commitLogin(surface: Surface, committed: String) {
        surface.login?.committedUrl = surface.webView.url?.takeIf {
            admitsSignInAddress(committed) && admitsSignInAddress(it) && BrowserWebOrigin.sameOrigin(committed, it) && pageFailure(surface) == null
        }
    }

    @androidx.annotation.ChecksSdkIntAtLeast(api = Build.VERSION_CODES.O)
    private fun attestsLoginFields(): Boolean =
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && BrowserLoginFields.supported()

    private fun createdAnswer(surface: Surface): JSObject = JSObject().apply { put("loginFields", surface.login != null) }

    private fun hasProtectedSurface(): Boolean =
        surfaces.values.any { it.policy.manualSignIn && !it.disposed }

    private fun protectedAddress(url: String?): String? =
        BrowserWebOrigin.of(url)?.takeIf { it.startsWith("https://") }

    private fun admitsSignInAddress(url: String): Boolean =
        protectedAddress(url) != null && BrowserPageHandoffs.identityProvider(url) == null

    private fun surfaceAddress(surface: Surface, url: String?): String? =
        if (surface.policy.manualSignIn) protectedAddress(url) else url

    private fun surfaceEvent(id: String, surface: Surface): JSObject = JSObject().apply {
        put("id", id)
        put("owner", surface.owner)
        put("session", surface.session)
        put("epoch", surface.epoch)
    }

    /** A dialog nobody will answer is dismissed: alert/confirm/prompt cancel, never accept. */
    private fun dismissDialogs(surface: Surface) {
        surface.dialogs.drain().forEach { it.cancel() }
        if (surface.leaveDialog != null) endAsked(surface)
        surface.leaveDialog = null
    }

    private fun endFullscreen(surface: Surface) {
        if (fullscreen?.surface === surface) exitFullscreen(tellPage = true)
    }

    /**
     * Ends what the page waits on, unanswered, once it navigated, was hidden or closed, and before
     * the host's own navigation ([loadForHost]): dialogs cancel, fullscreen ends, a file input gets
     * no files, site permissions are denied (the host hears `sitePermissionWithdrawn`) and the
     * download waiting for `saveDownload` is dropped.
     * A paused page keeps its file input and permission requests, since the system picker or
     * Android's runtime permission dialog for a grant may be what covers it.
     */
    private fun closeRequests(id: String, surface: Surface) {
        dismissDialogs(surface)
        endFullscreen(surface)
        val closed = surface.holds.close()
        closed.file?.callback?.onReceiveValue(null)
        closed.permissions.values.forEach { it.answer(emptySet()) }
        sitePermissionsWithdrawn(id, surface, closed.permissions.keys)
    }

    /**
     * Starts a load the host asked for (`navigate`, `reloadSurface`, `goBack`, `goForward`) after
     * ending what the page holds: a held dialog blocks the page, so WebView could not start the
     * load and no `pageStarted` would follow. A held leave-page dialog is cancelled like the
     * others; the load then runs the page's `beforeunload` again, which may hold a new one.
     */
    private fun loadForHost(id: String, surface: Surface, load: () -> Unit) {
        revokeLogin(surface)
        surface.login?.committedUrl = null
        surface.historyObservation = null
        closeRequests(id, surface)
        surface.upgrades.asked()
        load()
    }

    private fun cleartextPermitted(host: String): Boolean =
        NetworkSecurityPolicy.getInstance().isCleartextTrafficPermitted(host)

    private fun shownUrl(surface: Surface): String? = (surface.movedTooOften ?: surface.failedUrl ?: surface.webView.url)?.takeIf { it.isNotEmpty() && it != "about:blank" }

    private fun endAsked(surface: Surface) {
        if (shownUrl(surface) != null) surface.askedUrl = null
    }

    private fun loadAsked(id: String, surface: Surface, url: String, userGesture: Boolean) {
        surface.upgrades.asked()
        loadAddress(id, surface, url, userGesture, true)
    }

    private fun loadAddress(id: String, surface: Surface, url: String, userGesture: Boolean, asked: Boolean) {
        val next = surface.upgrades.next(url, ::cleartextPermitted)
        if (stopped(id, surface, url, next)) {
            surface.webView.stopLoading()
            return
        }
        val address = (next as? HttpLoad.Securely)?.address ?: url
        if (asked) surface.askedUrl = address
        if (!surface.policy.manualSignIn && BrowserPageHandoffs.identityProvider(address) != null) {
            handOff(id, surface, address, userGesture)
            endAsked(surface)
            return
        }
        if (asked) {
            surface.insecureOnly = null
            surface.movedTooOften = null
            surface.failedUrl = null
            surface.blockRetried = true
        }
        surface.mainRequest.set(address)
        surface.upgrading = null
        if (next is HttpLoad.Securely) {
            surface.upgrades.started(next)
            surface.upgrading = url to address
        }
        surface.gate.approve(url)
        surface.webView.loadUrl(address)
    }

    private fun stopped(id: String, surface: Surface, url: String, next: HttpLoad): Boolean {
        when (next) {
            is HttpLoad.StopInsecure -> reportInsecureOnly(id, surface, url, null)
            is HttpLoad.StopMoving -> {
                surface.insecureOnly = null
                surface.movedTooOften = next.address
                reportStopped(id, surface)
            }
            else -> return false
        }
        return true
    }

    private fun reportInsecureOnly(id: String, surface: Surface, address: String, secure: String?) {
        surface.insecureOnly = InsecureOnly(address, secure)
        surface.movedTooOften = null
        reportStopped(id, surface)
    }

    private fun reportStopped(id: String, surface: Surface) {
        surface.upgrading = null
        surface.askedUrl = null
        surface.historyObservation = null
        surface.gate.settle(null)
        if (isLive(surface)) notifyListeners("navigationChanged", surfaceState(id, surface))
    }

    private fun reportSecurityBlock(id: String, surface: Surface, address: String, flagged: Boolean) {
        if (blockedAddress(surface) == address && surface.flaggedUnsafe == flagged && !surface.blockRetried) return
        surface.securityBlocked = address
        surface.flaggedUnsafe = flagged
        surface.insecureOnly = null
        surface.movedTooOften = null
        surface.blockRetried = false
        surface.askedUrl = null
        surface.historyObservation = null
        revokeLogin(surface)
        surface.login?.committedUrl = null
        if (isLive(surface)) notifyListeners("navigationChanged", surfaceState(id, surface))
    }

    /** Tells the host its prompts for these site permission requests have nothing left to answer. */
    private fun sitePermissionsWithdrawn(id: String, surface: Surface, requestIds: Collection<String>) {
        if (!isLive(surface)) return
        for (requestId in requestIds) {
            notifyListeners("sitePermissionWithdrawn", surfaceEvent(id, surface).apply { put("requestId", requestId) })
        }
    }

    /**
     * The page withdrew a held site permission request (WebView's `onPermissionRequestCanceled`
     * or `onGeolocationPermissionsHidePrompt`): it leaves unanswered and frees its place.
     */
    private fun withdrawSitePermissions(id: String, view: WebView, match: (HeldSitePermission) -> Boolean) {
        val surface = surfaces[id]?.takeIf { it.webView === view } ?: return
        sitePermissionsWithdrawn(id, surface, surface.holds.permissions.withdraw { match(it) }.keys)
    }

    /**
     * Whether this surface's page may wait for the host to answer [event]: only the surface's own
     * `answersRequests` opts in, never `interceptNavigation` or another owner's listener.
     */
    private fun answers(surface: Surface, event: String): Boolean = surface.policy.answersRequests && hasListeners(event)

    private fun declared(permission: String): Boolean = try {
        activity.packageManager.getPackageInfo(activity.packageName, PackageManager.GET_PERMISSIONS)
            .requestedPermissions?.contains(permission) == true
    } catch (error: PackageManager.NameNotFoundException) {
        false
    }

    private fun granted(permission: String): Boolean =
        ContextCompat.checkSelfPermission(activity, permission) == PackageManager.PERMISSION_GRANTED

    /** Android runtime permissions the host app must still be granted for [kinds]. */
    private fun androidPermissionsToAsk(kinds: List<String>): List<String> =
        kinds.flatMap { BrowserSurfaceRequests.androidPermissionsToAsk(it, ::declared, ::granted).orEmpty() }.distinct()

    /**
     * Holds a camera, microphone or location request of a shown page's own top-level origin for the
     * host ([BrowserSitePrompt.origin]); anything else is denied at once. WebView names only the
     * requesting origin, never the frame, so a frame of the page's own origin counts as the page.
     * Another origin's request is still reported, with `topFrame: false` and no request id, so the
     * host can say it was blocked. Kinds the host app declares no Android permission for are never
     * offered.
     */
    private fun holdSitePermission(
        id: String,
        view: WebView,
        source: Any,
        requested: String?,
        asked: List<String>,
        answer: (Set<String>) -> Unit,
    ) {
        val surface = surfaces[id]
        val kinds = asked.filter { BrowserSurfaceRequests.androidPermissionsToAsk(it, ::declared, ::granted) != null }
        if (surface == null || surface.webView !== view || kinds.isEmpty() || !answers(surface, "sitePermissionRequested") ||
            !BrowserPageHandoffs.dialogMayWait(isLive(surface), surface.foregrounded && !surface.paused,
                surface.holds.permissions.size())) {
            answer(emptySet())
            return
        }
        val origin = BrowserSitePrompt.origin(view.url, view.url, requested, false)
        val topFrame = BrowserWebOrigin.of(requested) == BrowserWebOrigin.of(view.url)
        if (origin == null) answer(emptySet())
        // An insecure page's own request is refused without a word, as Chromium would.
        if (origin == null && topFrame) return
        notifyListeners("sitePermissionRequested", surfaceEvent(id, surface).apply {
            put("requestId", origin?.let { surface.holds.permissions.open(HeldSitePermission(source, it, kinds, answer)) } ?: JSObject.NULL)
            put("origin", origin ?: BrowserWebOrigin.of(requested) ?: JSObject.NULL)
            put("kinds", JSONArray(kinds))
            put("topFrame", topFrame)
            put("androidPermissions", JSONArray(if (origin == null) emptyList() else androidPermissionsToAsk(kinds)))
        })
    }

    /** Shows a page's fullscreen view above everything, the host included; Back leaves it. */
    private fun enterFullscreen(id: String, surface: Surface, view: View, callback: WebChromeClient.CustomViewCallback) {
        if (fullscreen != null || !isLive(surface) || !surface.foregrounded || surface.paused) {
            callback.onCustomViewHidden()
            return
        }
        val frame = FrameLayout(activity).apply {
            setBackgroundColor(Color.BLACK)
            addView(view, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        }
        activity.findViewById<ViewGroup>(android.R.id.content).addView(frame,
            FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        val decor = activity.window.decorView
        val insets = ViewCompat.getRootWindowInsets(decor)
        val bars = WindowCompat.getInsetsController(activity.window, decor)
        val before = SystemBars(bars.systemBarsBehavior,
            insets?.isVisible(WindowInsetsCompat.Type.statusBars()) ?: true,
            insets?.isVisible(WindowInsetsCompat.Type.navigationBars()) ?: true)
        bars.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        bars.hide(WindowInsetsCompat.Type.systemBars())
        // Added last, so Back leaves fullscreen before the host hears it.
        val back = object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() = exitFullscreen(tellPage = true)
        }
        activity.onBackPressedDispatcher.addCallback(back)
        revokeLogin(surface)
        fullscreen = Fullscreen(id, surface, frame, callback, back, before)
        notifyListeners("fullscreenChanged", surfaceEvent(id, surface).apply { put("active", true) })
    }

    /** Leaves fullscreen; [tellPage] when the host, not the page, ends it. */
    private fun exitFullscreen(tellPage: Boolean) {
        val shown = fullscreen ?: return
        fullscreen = null
        shown.back.remove()
        shown.frame.removeAllViews()
        (shown.frame.parent as? ViewGroup)?.removeView(shown.frame)
        // The host's own bars come back as they were: an immersive host stays immersive.
        WindowCompat.getInsetsController(activity.window, activity.window.decorView).apply {
            systemBarsBehavior = shown.bars.behavior
            if (shown.bars.status) show(WindowInsetsCompat.Type.statusBars()) else hide(WindowInsetsCompat.Type.statusBars())
            if (shown.bars.navigation) show(WindowInsetsCompat.Type.navigationBars()) else hide(WindowInsetsCompat.Type.navigationBars())
        }
        if (tellPage) {
            try {
                shown.callback.onCustomViewHidden()
            } catch (error: RuntimeException) {
                // error-policy:J1 A page that already left fullscreen has nothing to hide.
            }
        }
        if (!isLive(shown.surface)) return
        shown.surface.login?.fields?.retry()
        notifyListeners("fullscreenChanged", surfaceEvent(shown.id, shown.surface).apply { put("active", false) })
    }

    /**
     * Main-frame addresses this surface never loads: other-app links and sign-in pages that
     * refuse embedded WebViews. Each is reported once for the host to handle; returns true when
     * the navigation must be cancelled.
     */
    private fun handOff(
        id: String,
        surface: Surface,
        target: String,
        userGesture: Boolean,
        from: String? = surface.askedUrl ?: shownUrl(surface),
    ): Boolean {
        val window = surface.window ?: return tellHandOff(id, surface, target, userGesture, from)
        val opener = window.opener?.takeIf(::isLive)
        when (BrowserPageHandoffs.windowLoad(window.held, opener != null, target)) {
            BrowserPageHandoffs.WindowLoad.LOAD -> return !window.held && tellHandOff(id, surface, target, userGesture, from)
            BrowserPageHandoffs.WindowLoad.HAND_BACK -> opener?.let {
                tellHandOff(it.name.id, it, target, userGesture || (window.held && !window.reported), shownUrl(it))
            }
            BrowserPageHandoffs.WindowLoad.REFUSE -> Unit
        }
        closeWindow(surface, "handed-back")
        return true
    }

    private fun tellHandOff(id: String, surface: Surface, target: String, userGesture: Boolean, from: String?): Boolean {
        BrowserPageHandoffs.identityProvider(target)?.let { provider ->
            val requestId = UUID.randomUUID().toString()
            val site = BrowserSurfaceRequests.openableAddress(from, null, false, bridge.webView.url)
            surface.pendingIdentityProvider = requestId to site
            if (isLive(surface)) {
                notifyListeners("identityProviderRequested", surfaceEvent(id, surface).apply {
                    put("requestId", requestId)
                    put("provider", provider)
                    put("url", target)
                    put("openUrl", site ?: JSObject.NULL)
                    put("userGesture", userGesture)
                    put("browserAvailable", otherBrowser() != null)
                })
            }
            return true
        }
        if (!BrowserExternalLinkPolicy.external(target)) return false
        var action: String? = null
        var dataScheme: String? = null
        var targetPackage: String? = null
        var fallback: String? = null
        if (target.regionMatches(0, "intent:", 0, 7, ignoreCase = true)) {
            try {
                val parsed = Intent.parseUri(target, Intent.URI_INTENT_SCHEME)
                action = parsed.action
                dataScheme = parsed.data?.scheme
                targetPackage = parsed.`package`
                fallback = BrowserExternalLinkPolicy.fallback(parsed.getStringExtra("browser_fallback_url"))
            } catch (error: java.net.URISyntaxException) {
                // error-policy:J1 A malformed intent link is refused, never guessed at.
                action = "invalid"
            }
        }
        val handoff = BrowserExternalLinkPolicy.decide(target, userGesture, action, dataScheme,
            targetPackage, activity.packageName, setOf("capacitor"))
        surface.pendingExternalLink = if (handoff == BrowserExternalLinkPolicy.Handoff.REFUSE) null else target
        // A script's attempt to leave for another app is dropped without a word.
        if (userGesture && isLive(surface)) {
            notifyListeners("externalLinkRequested", surfaceEvent(id, surface).apply {
                put("url", target)
                put("handoff", handoff.name.lowercase().replace('_', '-'))
                put("fallbackUrl", fallback ?: JSObject.NULL)
            })
        }
        return true
    }

    private fun askDownload(surface: Surface, url: String, download: BrowserPageHandoffs.Download, userAgent: String?) {
        if (!isLive(surface)) return
        val requestId = surface.holds.holdDownload(HeldDownload(url, download, userAgent, BrowserWebOrigin.of(surface.webView.url)))
        notifyListeners("downloadRequested", surfaceEvent(surface.name.id, surface).apply {
            put("requestId", requestId)
            put("url", download.url ?: JSObject.NULL)
            put("fileName", download.fileName)
            put("mimeType", download.mimeType)
            put("contentLength", download.contentLength)
            put("pdf", download.pdf)
        })
    }

    /** Holds a page dialog for the host's answer, or dismisses it when nobody can answer. */
    private fun holdDialog(
        id: String,
        view: WebView,
        kind: BrowserPageHandoffs.DialogKind,
        message: String?,
        defaultValue: String?,
        result: JsResult,
    ): Boolean {
        val surface = surfaces[id]
        // A held dialog freezes the page, so it waits only for an owner that answers it.
        if (surface == null || surface.webView !== view || !answers(surface, "dialogRequested") ||
            !BrowserPageHandoffs.dialogMayWait(isLive(surface), surface.foregrounded && !surface.paused,
                surface.dialogs.size())) {
            result.cancel()
            if (kind == BrowserPageHandoffs.DialogKind.BEFORE_UNLOAD) surface?.takeIf { it.webView === view }?.let(::endAsked)
            return true
        }
        val dialogId = surface.dialogs.open(result)
        if (kind == BrowserPageHandoffs.DialogKind.BEFORE_UNLOAD) surface.leaveDialog = dialogId
        notifyListeners("dialogRequested", surfaceEvent(id, surface).apply {
            put("dialogId", dialogId)
            put("kind", kind.wire)
            put("message", BrowserPageHandoffs.text(message))
            if (kind == BrowserPageHandoffs.DialogKind.PROMPT) put("defaultText", BrowserPageHandoffs.text(defaultValue))
            put("url", view.url ?: JSObject.NULL)
        })
        return true
    }

    private fun requestNavigation(surface: Surface, url: String, redirect: Boolean, userGesture: Boolean, method: String) {
        surface.window?.takeIf { it.held }?.let {
            it.asked = { requestNavigation(surface, url, redirect, userGesture, method) }
            reportWindow(surface, url)
            return
        }
        if (!isLive(surface)) return
        notifyListeners("navigationRequested", surfaceEvent(surface.name.id, surface).apply {
            put("url", url)
            put("redirect", redirect)
            put("userGesture", userGesture)
            // A held POST is not replayed: navigate() loads the address with GET.
            put("method", method)
        })
    }

    private fun holdWindow(opener: Surface, message: android.os.Message): Boolean {
        val transport = message.obj as? WebView.WebViewTransport ?: return false
        val waiting = surfaces.values.count { it.window?.held == true && it.window.opener === opener }
        if (!hasListeners("windowRequested") ||
            !BrowserPageHandoffs.dialogMayWait(isLive(opener), opener.foregrounded && !opener.paused, waiting)) return false
        val name = SurfaceName(UUID.randomUUID().toString())
        val surface = try {
            openPage(name, opener.policy, NativeOwnerIdentity(opener.owner, opener.session, opener.epoch),
                opener.webView.settings.textZoom, OpenedWindow(opener))
        } catch (error: SurfaceRefusal) {
            // error-policy:J1 A window this device cannot hold under the opener's policy is refused to the page.
            Log.w(TAG, "Could not hold a page's new window", error)
            return false
        }
        surfaces[name.id] = surface
        transport.webView = surface.webView
        message.sendToTarget()
        // spec/os/browser/surface/lifecycle.md, "A page's window becomes a surface with its opener's whole policy, and only such a surface closes when its page closes itself"
        mainHandler.post {
            if (surface.disposed) return@post
            try {
                attachPage(surface)
            } catch (error: Exception) {
                // error-policy:J1 A window whose controls cannot be installed is never shown.
                Log.w(TAG, "Could not install controls on a page's new window", error)
                dropWindow(surface)
            }
        }
        HandlerCompat.postDelayed(mainHandler, { reportWindow(surface, null) }, name, WINDOW_ADDRESS_MS)
        HandlerCompat.postDelayed(mainHandler, { dropWindow(surface) }, name, WINDOW_HELD_MS)
        return true
    }

    private fun reportWindow(surface: Surface, url: String?) {
        val window = surface.window ?: return
        if (!window.held || window.reported || surface.disposed) return
        window.reported = true
        window.loading = url.takeIf { window.asked == null }
        window.opener?.takeIf(::isLive)?.let { opener ->
            notifyListeners("windowRequested", surfaceEvent(opener.name.id, opener).apply {
                put("windowId", surface.name.id)
                put("url", url ?: JSObject.NULL)
            })
        }
    }

    private fun claimWindow(call: PluginCall, id: String, windowId: String, url: String?, textZoom: Int?) {
        if (WINDOW_POLICY.any(call.data::has)) {
            call.reject("A page's own window keeps its opener's options", "INVALID_REQUEST")
            return
        }
        activity.runOnUiThread {
            val identity = requireActiveIdentity(call, "createSurface") ?: return@runOnUiThread
            val surface = surfaces[windowId]?.takeIf {
                it.window?.held == true && NativeOwnerIdentity(it.owner, it.session, it.epoch) == identity
            }
            val window = surface?.window ?: run {
                call.reject("No window of a page waits under this id", "WINDOW_UNAVAILABLE")
                return@runOnUiThread
            }
            if (id != windowId && surfaces.containsKey(id)) {
                call.reject("surface $id already exists with different owner/session/policy")
                return@runOnUiThread
            }
            surfaces.remove(windowId)
            surface.name.id = id
            surfaces[id] = surface
            window.held = false
            mainHandler.removeCallbacksAndMessages(surface.name)
            textZoom?.let { surface.webView.settings.textZoom = it }
            surface.requestedUrl = url
            call.resolve(createdAnswer(surface))
            val asked = window.asked
            window.asked = null
            if (url != null && (asked != null || surface.mainRequest.get() == null) &&
                !BrowserNavigationPolicy.sameAddress(url, window.loading)) {
                loadAsked(id, surface, url, false)
            } else {
                asked?.invoke()
            }
            window.file?.invoke()
            window.file = null
            if (isLive(surface) && shownUrl(surface) != null) notifyListeners("navigationChanged", surfaceState(id, surface))
        }
    }

    private fun closeWindow(surface: Surface, reason: String) {
        mainHandler.post {
            val id = surface.name.id
            if (surfaces[id] !== surface) return@post
            val live = isLive(surface)
            disposeSurface(id, surface)
            surfaces.remove(id)
            if (live) notifyListeners("surfaceClosed", surfaceEvent(id, surface).apply { put("reason", reason) })
        }
    }

    private fun dropWindows(opener: Surface) {
        surfaces.values.filter { it.window?.held == true && it.window.opener === opener }.forEach(::dropWindow)
    }

    private fun dropWindow(surface: Surface) {
        disposeSurface(surface.name.id, surface)
        surfaces.remove(surface.name.id)
    }

    private fun stopHostSaves(surface: Surface) {
        surface.hostSaves.toList().forEach { it.run() }
        surface.hostSaves.clear()
    }

    private fun closePage(id: String, surface: Surface, reason: String) {
        closeRequests(id, surface)
        stopHostSaves(surface)
        surface.pendingExternalLink = null
        surface.pendingIdentityProvider = null
        surfaces.values.forEach { if (it.window?.opener === surface) it.window.opener = null }
        if (surface.disposed) return
        surface.historyObservation = null
        surface.control?.interrupt(reason, navigation = true)
        revokeLogin(surface)
        surface.login?.fields?.close()
        surface.container.visibility = View.GONE
        surface.foregrounded = false
        surface.webView.stopLoading()
        (surface.container.parent as? ViewGroup)?.removeView(surface.container)
        surface.container.removeView(surface.webView)
        surface.webView.destroy()
        surface.disposed = true
        mainHandler.removeCallbacksAndMessages(surface.name)
        if (surface.policy.layer == SurfaceLayer.BELOW_HOST) releaseUnusedRouter()
    }

    private fun disposeSurface(id: String, surface: Surface) {
        dropWindows(surface)
        closePage(id, surface, "The native page was closed")
        releaseProfile(surface)
    }

    @PluginMethod
    fun createSurface(call: PluginCall) {
        val id = call.getString("id") ?: run {
            call.reject("createSurface requires an id")
            return
        }
        val url = call.getString("url")
        val requestedZoom = call.data.opt("textZoom").takeUnless { it == JSONObject.NULL }
        val textZoom = textZoom(requestedZoom)
        if (requestedZoom != null && textZoom == null) {
            call.reject("createSurface textZoom must be a whole percentage from 50 to 300", "INVALID_REQUEST")
            return
        }
        call.getString("windowId")?.let { return claimWindow(call, id, it, url, textZoom) }
        val process = call.getString("process")
        if (process != "isolated" && process != "shared") {
            call.reject("createSurface requires an explicit process policy (isolated|shared)")
            return
        }
        val storage = call.getString("storage")
        if (storage != "isolated" && storage != "shared") {
            call.reject("createSurface requires an explicit storage policy (isolated|shared)")
            return
        }
        val interceptNavigation = call.getBoolean("interceptNavigation", false) ?: false
        val answersRequests = call.getBoolean("answersRequests", false) ?: false
        val profileKey = call.getString("profileKey")
        val purpose = call.data.opt("purpose")
        val manualSignIn = purpose == "manual-sign-in"
        if (purpose != null && purpose != JSONObject.NULL && !manualSignIn) {
            call.reject("createSurface purpose is invalid", "INVALID_REQUEST")
            return
        }
        val loginFields = call.getBoolean("loginFields", false) ?: false
        val childWindows = call.getBoolean("childWindows", false) ?: false
        if (childWindows && storage == "isolated" && profileKey == null) {
            call.reject("childWindows needs a profileKey or shared storage", "INVALID_REQUEST")
            return
        }
        if (manualSignIn && (process != "isolated" || storage != "isolated" || profileKey != null ||
                interceptNavigation || answersRequests || loginFields || childWindows || (url != null && !admitsSignInAddress(url)))) {
            call.reject("Manual sign-in requires an isolated temporary HTTPS surface", "INVALID_REQUEST")
            return
        }
        if (manualSignIn && !attestsLoginFields()) {
            call.reject("This WebView does not attest password field origins", "UNSUPPORTED")
            return
        }
        if (profileKey != null && (storage != "isolated" || !BrowserProfilePolicy.validKey(profileKey))) {
            call.reject("createSurface profileKey needs isolated storage and 1 to 128 plain characters")
            return
        }
        val layer = SurfaceLayer.parse(call.data.opt("layer").takeUnless { it == JSONObject.NULL }) ?: run {
            call.reject("createSurface layer must be above-host or below-host")
            return
        }
        val policy = SurfacePolicy(process, storage, profileKey, layer, interceptNavigation, answersRequests, loginFields, childWindows, manualSignIn)

        activity.runOnUiThread {
            val identity = requireActiveIdentity(call, "createSurface") ?: return@runOnUiThread
            val owner = identity.owner
            val session = identity.session
            val existing = surfaces[id]
            if (existing != null) {
                if (existing.disposed) {
                    call.reject("surface $id is awaiting native teardown")
                    return@runOnUiThread
                }
                if (
                    existing.owner != owner || existing.session != session ||
                    existing.epoch != identity.epoch ||
                    existing.policy != policy
                ) {
                    call.reject("surface $id already exists with different owner/session/policy")
                    return@runOnUiThread
                }
                textZoom?.let { existing.webView.settings.textZoom = it }
                val repeated = url == existing.requestedUrl
                if (url != null) existing.requestedUrl = url
                if (url != null && !repeated && existing.webView.url != url) {
                    revokeLogin(existing)
                    existing.login?.committedUrl = null
                    loadAsked(id, existing, url, false)
                }
                call.resolve(createdAnswer(existing))
                return@runOnUiThread
            }
            val surface = try {
                openPage(SurfaceName(id), policy, identity, textZoom, null)
            } catch (error: SurfaceRefusal) {
                call.reject(error.message, error.code, error.cause)
                return@runOnUiThread
            }
            surfaces[id] = surface
            if (manualSignIn) protectedSurfaceGeneration += 1
            surface.requestedUrl = url
            if (url != null) loadAsked(id, surface, url, false)
            call.resolve(createdAnswer(surface))
        }
    }

    private fun openPage(name: SurfaceName, policy: SurfacePolicy, identity: NativeOwnerIdentity, textZoom: Int?, window: OpenedWindow?): Surface {
        val id by name::id
        val manualSignIn = policy.manualSignIn
        val host = findNearestFrameLayoutAncestor(bridge.webView)
            ?: throw SurfaceRefusal("host webview has no FrameLayout ancestor to attach the surface to", null, null)
        val branch = hostBranch(host, bridge.webView)
            ?: throw SurfaceRefusal("host webview is not inside its FrameLayout ancestor", null, null)
        val container = OccludingSurfaceLayout(activity, policy.layer)
        val webView = if (manualSignIn || policy.loginFields) AttestedLoginWebView(activity) else WebView(activity)
        val gate = BrowserMainFrameGate()
        window?.opener?.let { gate.commit(it.webView.url) }
        // The latest main-frame address requested (any thread), which tells a page's own
        // certificate error from a subresource's.
        val mainRequest = AtomicReference<String?>()
        // Every frame's requests after a task effect (SurfaceControlChannel arms it).
        val effects = BrowserEffectWatch()
        fun noContent() = WebResourceResponse("text/plain", "utf-8", 204, "No Content", emptyMap(), ByteArrayInputStream(ByteArray(0)))
        webView.webViewClient = object : WebViewClient() {
            // loadUrl() (the host's navigate) never reaches this callback, so an approved
            // address is not intercepted again. POST form submissions do not reach it either;
            // shouldInterceptRequest holds those. A server redirect does: one that continues
            // the host's approved navigation goes on; any other is decided like a link, and a
            // held redirect ends that approval (BrowserMainFrameGate).
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val surface = surfaces[id]
                if (surface == null || surface.webView !== view) return false
                val target = request.url.toString()
                if (request.isForMainFrame && manualSignIn && !admitsSignInAddress(target)) return true
                val redirect = request.isRedirect && request.isForMainFrame
                val from = if (redirect) surface.askedUrl ?: shownUrl(surface) else shownUrl(surface)
                if (request.isForMainFrame && handOff(id, surface, target, request.hasGesture(), from)) {
                    if (redirect) endAsked(surface)
                    return true
                }
                if (request.isForMainFrame && request.hasGesture() && !redirect && surface.upgrading == null) surface.upgrades.asked()
                if (redirect) surface.upgrading = null
                val address = if (request.isForMainFrame) SecureUpgrades.secureVersion(target, ::cleartextPermitted) ?: target else target
                fun allow(): Boolean {
                    if (request.isForMainFrame) {
                        if (!redirect) surface.askedUrl = null
                        window?.asked = null
                        reportWindow(surface, target)
                    }
                    if (address == target) return false
                    if (stopped(id, surface, target, surface.upgrades.next(target, ::cleartextPermitted))) return true
                    loadAddress(id, surface, target, request.hasGesture(), false)
                    return true
                }
                if (request.isForMainFrame) mainRequest.set(address)
                if (!surface.policy.interceptNavigation) return allow()
                if (redirect && surface.gate.redirect(target)) return allow()
                fun hold() {
                    if (!redirect) return
                    surface.gate.settle(null)
                    endAsked(surface)
                }
                return when (BrowserNavigationPolicy.decide(if (window == null) view.url else gate.committed(), address, request.isForMainFrame)) {
                    BrowserNavigationPolicy.Decision.ALLOW -> allow()
                    BrowserNavigationPolicy.Decision.BLOCK -> {
                        hold()
                        true
                    }
                    BrowserNavigationPolicy.Decision.REQUEST -> {
                        hold()
                        requestNavigation(surface, target, request.isRedirect, request.hasGesture(), "GET")
                        true
                    }
                }
            }

            // Network thread. A main-frame request to an origin the host has not approved
            // gets a local empty 204, which ends the navigation without sending anything.
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                val now = System.currentTimeMillis()
                if (request.isForMainFrame && manualSignIn && !admitsSignInAddress(request.url.toString())) {
                    return noContent()
                }
                if (request.isForMainFrame && window?.held == true) {
                    val target = request.url.toString()
                    val loads = BrowserPageHandoffs.windowLoad(true, true, target) == BrowserPageHandoffs.WindowLoad.LOAD
                    if (!loads || !policy.interceptNavigation || gate.admit(target)) mainHandler.post {
                        surfaces[id]?.takeIf { it.webView === view }?.let { if (loads) reportWindow(it, target) else handOff(id, it, target, true) }
                    }
                    if (!loads) return noContent()
                }
                if (request.isForMainFrame) mainRequest.set(request.url.toString())
                if (manualSignIn) return null
                if (!policy.interceptNavigation || !request.isForMainFrame) {
                    effects.observe(request.url.toString(), request.method, request.isForMainFrame, now,
                        request.requestHeaders?.get("Accept"))
                    return null
                }
                val target = request.url.toString()
                if (gate.admit(target)) {
                    effects.observe(target, request.method, true, now)
                    return null
                }
                val method = request.method ?: "GET"
                val gesture = request.hasGesture()
                view.post {
                    surfaces[id]?.takeIf { it.webView === view }?.let { requestNavigation(it, target, false, gesture, method.uppercase()) }
                }
                return noContent()
            }

            override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                effects.close(System.currentTimeMillis())
                surfaces.values.firstOrNull { it.webView === view }?.let {
                    it.control?.interrupt("The native page navigated", navigation = true)
                    revokeLogin(it)
                    it.login?.committedUrl = null
                    it.historyObservation = null
                    it.pageRevision += 1
                    it.pageError = null
                    it.failedUrl = null
                    it.movedTooOften = null
                    // The error page of a blocked address commits at that address.
                    if (it.securityBlocked != url) {
                        it.securityBlocked = null
                        it.flaggedUnsafe = false
                    }
                    it.insecureOnly?.let { insecure ->
                        if (url != insecure.address && url != insecure.secure) it.insecureOnly = null
                    }
                    it.askedUrl = null
                    closeRequests(id, it)
                    dropWindows(it)
                    if (url != "about:blank") window?.started = true
                    window?.file = null
                    it.pendingExternalLink = null
                    it.pendingIdentityProvider = null
                    // A capture grant's autoplay lasts for its page only (finishSitePermission).
                    view.settings.mediaPlaybackRequiresUserGesture = true
                    // WebView starts pages for the main frame only. After closeRequests, so the
                    // host hears every sitePermissionWithdrawn this start caused before it.
                    val reportedUrl = surfaceAddress(it, url)
                    if (reportedUrl != null && surfaces[id] === it && isLive(it)) {
                        notifyListeners("pageStarted", surfaceEvent(id, it).apply { put("url", reportedUrl) })
                    }
                }
                gate.commit(url)
            }

            override fun onPageCommitVisible(view: WebView, url: String) {
                val surface = surfaces[id]?.takeIf { it.webView === view } ?: return
                if (surface.blockRetried && surface.securityBlocked == url && surface.pageError == null) {
                    surface.securityBlocked = null
                    surface.flaggedUnsafe = false
                    if (isLive(surface)) notifyListeners("navigationChanged", surfaceState(id, surface))
                }
                commitLogin(surface, url)
                surface.login?.fields?.retry()
            }

            // History traversal must never silently resubmit a payment/form POST.
            override fun onFormResubmission(view: WebView, dontResend: android.os.Message, resend: android.os.Message) {
                dontResend.sendToTarget()
            }

            // A certificate error is never passed. The page's own is reported so the host can
            // show a security block; a subresource's only fails that resource.
            override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
                handler.cancel()
                val surface = surfaces[id] ?: return
                if (surface.webView !== view || error.url != mainRequest.get()) return
                surface.upgrading = null
                reportSecurityBlock(id, surface, error.url, false)
            }

            @androidx.annotation.RequiresApi(Build.VERSION_CODES.O_MR1)
            override fun onSafeBrowsingHit(view: WebView, request: WebResourceRequest, threatType: Int, callback: SafeBrowsingResponse) {
                callback.backToSafety(false)
                val surface = surfaces[id]?.takeIf { it.webView === view } ?: return
                val flagged = request.url.toString()
                reportSecurityBlock(id, surface, if (request.isForMainFrame) flagged else view.url ?: flagged, true)
            }

            // A pinch changes the scale every frame, so the host hears once it settles.
            override fun onScaleChanged(view: WebView, oldScale: Float, newScale: Float) {
                val surface = surfaces[id] ?: return
                val scale = BrowserSurfaceRequests.pageScale(newScale, density())
                if (surface.webView !== view || scale == surface.pageScale) return
                surface.pageScale = scale
                mainHandler.removeCallbacksAndMessages(surface)
                HandlerCompat.postDelayed(mainHandler, {
                    if (surfaces[id] === surface && isLive(surface)) notifyListeners("navigationChanged", surfaceState(id, surface))
                }, surface, 150)
            }

            // WebView follows a refused certificate with a generic error; pageFailure reports the certificate.
            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (!request.isForMainFrame) return
                val surface = surfaces.values.firstOrNull { it.webView === view } ?: return
                val reason = error.description.toString()
                val failed = request.url.toString()
                surface.pageError = reason
                surface.failedUrl = failed
                surface.movedTooOften = null
                surface.askedUrl = null
                revokeLogin(surface)
                surface.login?.committedUrl = null
                if (!surface.policy.manualSignIn && surface.securityBlocked == null) {
                    SecureUpgrades.insecureOnly(failed, reason, surface.upgrading)?.let { reportInsecureOnly(id, surface, it, failed) }
                }
            }

            override fun onPageFinished(view: WebView, url: String) {
                if (BrowserNavigationPolicy.sameDocument(url, mainRequest.get())) gate.settle(url)
                val surface = surfaces[id] ?: return
                if (surface.webView !== view || surface.disposed) return
                if (url == mainRequest.get() || BrowserNavigationPolicy.sameAddress(url, surface.askedUrl)) endAsked(surface)
                if (view.url != url && surface.failedUrl != url) return
                if (url == mainRequest.get() && pageFailure(surface) == null) surface.upgrades.loaded()
                surface.upgrading = null
                if (!isLive(surface)) return
                surface.login?.fields?.retry()
                notifyListeners("navigationChanged", surfaceState(id, surface))
            }

            // Same-document moves (pushState, fragments) change the address and history
            // without a page load; the host re-reads state as it does after a load.
            override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
                val surface = surfaces[id] ?: return
                if (surface.webView !== view) return
                surface.historyObservation = null
                surface.pageRevision += 1
                surface.login?.committedUrl?.let {
                    revokeLogin(surface)
                    commitLogin(surface, it)
                }
                if (isReload || !isLive(surface) || view.progress < 100) return
                gate.commit(url)
                notifyListeners("navigationChanged", surfaceState(id, surface))
            }

            // Returning true keeps the host activity alive when this page's renderer crashes or
            // Android reclaims it. The WebView is unusable afterwards, so only its surface closes.
            // Android calls this only on API 26+, where RenderProcessGoneDetail exists.
            @androidx.annotation.RequiresApi(Build.VERSION_CODES.O)
            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                val surface = surfaces[id]
                if (surface == null || surface.webView !== view) {
                    (view.parent as? ViewGroup)?.removeView(view)
                    view.destroy()
                    return true
                }
                val url = view.url
                val live = isLive(surface)
                try {
                    disposeSurface(id, surface)
                } catch (error: RuntimeException) {
                    // error-policy:J1 A dead renderer must never take the host down with it.
                    Log.w(TAG, "Could not release crashed Browser surface", error)
                }
                surfaces.remove(id)
                if (live) {
                    notifyListeners("surfaceCrashed", surfaceEvent(id, surface).apply {
                        put("didCrash", detail.didCrash())
                        put("url", surfaceAddress(surface, url) ?: JSObject.NULL)
                    })
                }
                return true
            }
        }
        webView.webChromeClient = object : WebChromeClient() {
            override fun onJsAlert(view: WebView, url: String?, message: String?, result: JsResult) =
                holdDialog(id, view, BrowserPageHandoffs.DialogKind.ALERT, message, null, result)

            override fun onJsConfirm(view: WebView, url: String?, message: String?, result: JsResult) =
                holdDialog(id, view, BrowserPageHandoffs.DialogKind.CONFIRM, message, null, result)

            override fun onJsPrompt(view: WebView, url: String?, message: String?, defaultValue: String?, result: JsPromptResult) =
                holdDialog(id, view, BrowserPageHandoffs.DialogKind.PROMPT, message, defaultValue, result)

            override fun onJsBeforeUnload(view: WebView, url: String?, message: String?, result: JsResult) =
                holdDialog(id, view, BrowserPageHandoffs.DialogKind.BEFORE_UNLOAD, message, null, result)

            // A file input waits for the host; only its answer opens the system picker.
            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                val surface = surfaces[id]
                if (surface == null || surface.webView !== view || !isLive(surface) || !surface.foregrounded ||
                    surface.paused || params.mode == FileChooserParams.MODE_SAVE || !answers(surface, "fileChooserRequested")) {
                    callback.onReceiveValue(null)
                    return true
                }
                val held = HeldFileChooser(callback,
                    BrowserSurfaceRequests.acceptTypes(params.acceptTypes), params.mode == FileChooserParams.MODE_OPEN_MULTIPLE)
                val (requestId, replaced) = surface.holds.holdFile(held)
                replaced?.callback?.onReceiveValue(null)
                notifyListeners("fileChooserRequested", surfaceEvent(id, surface).apply {
                    put("requestId", requestId)
                    put("acceptTypes", JSONArray(held.acceptTypes))
                    put("multiple", held.multiple)
                    put("capture", params.isCaptureEnabled)
                })
                return true
            }

            override fun onPermissionRequest(request: PermissionRequest) =
                holdSitePermission(id, webView, request, request.origin?.toString(), BrowserSurfaceRequests.mediaKinds(request.resources)) { granted ->
                    val resources = BrowserSurfaceRequests.mediaResources(granted)
                    try {
                        if (resources.isEmpty()) request.deny() else request.grant(resources.toTypedArray())
                    } catch (error: RuntimeException) {
                        // error-policy:J1 The page already withdrew this request.
                    }
                }

            // Never retained: WebView asks again next time, and the host answers again.
            override fun onGeolocationPermissionsShowPrompt(origin: String?, callback: GeolocationPermissions.Callback) =
                holdSitePermission(id, webView, callback, origin, listOf(BrowserSitePrompt.LOCATION)) { granted ->
                    callback.invoke(origin, BrowserSitePrompt.LOCATION in granted, false)
                }

            // The page withdrew its request (it navigated, or the frame went away), as the tab host hears too.
            override fun onPermissionRequestCanceled(request: PermissionRequest) =
                withdrawSitePermissions(id, webView) { it.source === request }

            override fun onGeolocationPermissionsHidePrompt() =
                withdrawSitePermissions(id, webView) { it.source is GeolocationPermissions.Callback }

            override fun onShowCustomView(view: View, callback: CustomViewCallback) {
                val surface = surfaces[id]
                if (surface == null || surface.webView !== webView || manualSignIn) callback.onCustomViewHidden()
                else enterFullscreen(id, surface, view, callback)
            }

            override fun onHideCustomView() {
                if (fullscreen?.surface?.webView === webView) exitFullscreen(tellPage = false)
            }

            override fun onCloseWindow(closing: WebView) {
                surfaces[id]?.takeIf { it.webView === closing && it.window != null }?.let { closeWindow(it, "page-closed") }
            }

            // A new window never opens by itself. A tapped window's address is caught by a
            // throwaway WebView that never loads it, then reported for the host to check.
            override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: android.os.Message): Boolean {
                val surface = surfaces[id] ?: return false
                if (surface.webView !== view || !isLive(surface) || manualSignIn || !isUserGesture) return false
                if (policy.childWindows) return holdWindow(surface, resultMsg)
                val catcher = WebView(activity)
                surface.profileName?.let { WebViewCompat.setProfile(catcher, it) }
                catcher.settings.javaScriptEnabled = false
                var settled = false
                fun settle(target: String?) {
                    if (settled) return
                    settled = true
                    mainHandler.post { catcher.stopLoading(); catcher.destroy() }
                    val current = surfaces[id]
                    if (target == null || current !== surface || !isLive(surface)) return
                    if (handOff(id, surface, target, true, shownUrl(surface))) return
                    if (BrowserPageHandoffs.window(true, target) != BrowserPageHandoffs.WindowDecision.REQUEST) return
                    if (surface.policy.interceptNavigation) {
                        notifyListeners("navigationRequested", surfaceEvent(id, surface).apply {
                            put("url", target)
                            put("redirect", false)
                            put("userGesture", true)
                            put("method", "GET")
                            put("newWindow", true)
                        })
                    } else {
                        // Without interception a tapped window opened in place before, so it still does.
                        loadAsked(id, surface, target, true)
                    }
                }
                catcher.webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(v: WebView, request: WebResourceRequest): Boolean {
                        settle(request.url.toString())
                        return true
                    }

                    override fun shouldInterceptRequest(v: WebView, request: WebResourceRequest): WebResourceResponse? {
                        if (!request.isForMainFrame) return null
                        val target = request.url.toString()
                        mainHandler.post { settle(target) }
                        return WebResourceResponse("text/plain", "utf-8", 204, "No Content", emptyMap(),
                            ByteArrayInputStream(ByteArray(0)))
                    }

                    @androidx.annotation.RequiresApi(Build.VERSION_CODES.O)
                    override fun onRenderProcessGone(v: WebView, detail: RenderProcessGoneDetail): Boolean {
                        settle(null)
                        return true
                    }
                }
                // about:blank windows written by script never name an address; drop them.
                mainHandler.postDelayed({ settle(null) }, 3000)
                (resultMsg.obj as WebView.WebViewTransport).webView = catcher
                resultMsg.sendToTarget()
                return true
            }
        }
        webView.setDownloadListener { downloadUrl, userAgent, contentDisposition, mimeType, contentLength ->
            if (manualSignIn) return@setDownloadListener
            val surface = surfaces[id]?.takeIf { it.webView === webView && !it.disposed } ?: return@setDownloadListener
            surface.askedUrl = null
            val download = BrowserPageHandoffs.Download(downloadUrl,
                URLUtil.guessFileName(downloadUrl, contentDisposition, mimeType), mimeType, contentLength)
            val opener = window?.opener?.takeIf { isLive(it) && it.foregrounded }
            when (BrowserPageHandoffs.windowFile(window?.held == true, opener != null, window?.started == true)) {
                BrowserPageHandoffs.WindowFile.ASK_HERE -> askDownload(surface, downloadUrl, download, userAgent)
                BrowserPageHandoffs.WindowFile.ASK_ONCE_CLAIMED -> window?.file = { askDownload(surface, downloadUrl, download, userAgent) }
                BrowserPageHandoffs.WindowFile.ASK_OPENER -> opener?.let {
                    askDownload(it, downloadUrl, download, userAgent)
                    closeWindow(surface, "handed-back")
                }
            }
        }
        webView.settings.setSupportMultipleWindows(!manualSignIn)
        if (manualSignIn || policy.loginFields) webView.importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
        if (manualSignIn) {
            webView.settings.mixedContentMode = android.webkit.WebSettings.MIXED_CONTENT_NEVER_ALLOW
        }
        webView.settings.javaScriptCanOpenWindowsAutomatically = false
        webView.settings.javaScriptEnabled = true
        webView.settings.domStorageEnabled = true
        webView.settings.databaseEnabled = true
        // Pinch zoom and wide pages shown whole, as in a browser; no on-screen zoom buttons.
        webView.settings.builtInZoomControls = true
        webView.settings.displayZoomControls = false
        webView.settings.useWideViewPort = true
        webView.settings.loadWithOverviewMode = true
        textZoom?.let { webView.settings.textZoom = it }
        container.addView(
            webView,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )

        // Storage isolation via multi-profile. Fail-fast: no silent degrade
        // to the shared default profile on an unsupported system WebView.
        var profileName: String? = null
        fun refuse(message: String, code: String? = null, cause: Exception? = null): Nothing {
            host.removeView(container)
            webView.destroy()
            if (policy.layer == SurfaceLayer.BELOW_HOST) releaseUnusedRouter()
            if (policy.profileKey == null) profileName?.let(::retireProfile)
            throw SurfaceRefusal(message, code, cause)
        }
        if (policy.storage == "isolated") {
            if (
                !supportsIsolatedStorage(
                    WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE),
                )
            ) {
                refuse("isolated storage requires WebView multi-profile support; system WebView is too old")
            }
            val profileId = if (manualSignIn) "$id:${UUID.randomUUID()}" else id
            profileName = if (policy.profileKey == null) profileName(identity.owner, identity.session, identity.epoch, profileId)
                else keyedProfileName(identity.owner, policy.profileKey).also {
                    // A purge that could not delete it yet already cleared it; it starts a new life.
                    retiredProfiles.remove(it)
                    profilePrefs.edit().remove("purge:$it").apply()
                    touchProfile(it)
                }
            val profile = ProfileStore.getInstance().getOrCreateProfile(profileName)
            WebViewCompat.setProfile(webView, profile.name)
            // A keyed profile is the person's own browser, so embedded sign-ins may use
            // third-party cookies there, as in the tab host's normal tabs.
            if (policy.profileKey != null) profile.cookieManager.setAcceptThirdPartyCookies(webView, true)
        }
        // shared storage ⇒ the default profile (host-scoped store).

        val lp = FrameLayout.LayoutParams(0, 0)
        host.addView(container, surfaceInsertIndex(policy.layer, host.indexOfChild(branch)), lp)
        container.visibility = View.GONE
        if (policy.layer == SurfaceLayer.BELOW_HOST) {
            placeInputRouter(host, branch)
            // TalkBack reads host chrome first, then the website.
            if (bridge.webView.id != View.NO_ID) webView.accessibilityTraversalAfter = bridge.webView.id
        }
        // The renderer handle proves separation from the app process, which
        // is the strongest Android WebView guarantee. Android may reuse the
        // sandboxed renderer between WebViews, so this does not claim a
        // permanent per-tab crash boundary.
        val rendererFeatureSupported =
            WebViewFeature.isFeatureSupported(WebViewFeature.GET_WEB_VIEW_RENDERER)
        val rendererHandlePresent = rendererFeatureSupported &&
            WebViewCompat.getWebViewRenderProcess(webView) != null
        if (
            policy.process == "isolated" &&
            !supportsIsolatedRenderer(
                Build.VERSION.SDK_INT,
                rendererFeatureSupported,
                rendererHandlePresent,
            )
        ) {
            refuse("isolated process policy requires an out-of-app WebView renderer, which is unavailable on this device")
        }

        val surface = Surface(
            name,
            container,
            webView,
            policy,
            identity.owner,
            identity.session,
            identity.epoch,
            profileName,
            window,
            effects,
            gate = gate,
            mainRequest = mainRequest,
        )
        if (window != null) return surface
        val attached = try {
            attachPage(surface)
        } catch (error: Exception) {
            refuse("Could not install isolated browser control", cause = error)
        }
        if (!attached) refuse("Could not install origin-attested password fields", "UNSUPPORTED")
        return surface
    }

    private fun attachPage(surface: Surface): Boolean {
        val policy = surface.policy
        if (!policy.manualSignIn && SurfaceControlChannel.supported()) surface.control = SurfaceControlChannel(surface.webView, pageControl, surface.effects)
        if ((policy.manualSignIn || policy.loginFields) && attestsLoginFields()) {
            BrowserLoginFields.install(surface.webView, { loginSnapshot(surface) }, BrowserAutofillExtras.ELIZA_PASSWORDS)?.let {
                surface.container.addView(it.anchor, FrameLayout.LayoutParams(-1, -1))
                surface.login = SiteLogin(it)
            }
        }
        return surface.login != null || !policy.manualSignIn
    }

    @PluginMethod
    fun setBounds(call: PluginCall) {
        val id = call.getString("id") ?: run {
            call.reject("setBounds requires an id")
            return
        }
        val x = call.getDouble("x")
        val y = call.getDouble("y")
        val width = call.getDouble("width")
        val height = call.getDouble("height")
        val rawOuterClip = call.getObject("outerClip")
        val rawCornerRadii = rawOuterClip?.optJSONObject("cornerRadii")
        if (x == null || y == null || width == null || height == null || rawOuterClip == null || rawCornerRadii == null) {
            call.reject("setBounds requires page bounds and an outerClip with cornerRadii")
            return
        }
        val outerClip = HostOuterClip(
            x = rawOuterClip.optDouble("x", Double.NaN),
            y = rawOuterClip.optDouble("y", Double.NaN),
            width = rawOuterClip.optDouble("width", Double.NaN),
            height = rawOuterClip.optDouble("height", Double.NaN),
            topLeftRadius = rawCornerRadii.optDouble("topLeft", Double.NaN),
            topRightRadius = rawCornerRadii.optDouble("topRight", Double.NaN),
            bottomRightRadius = rawCornerRadii.optDouble("bottomRight", Double.NaN),
            bottomLeftRadius = rawCornerRadii.optDouble("bottomLeft", Double.NaN),
        )
        if (
            !x.isFinite() || !y.isFinite() || !width.isFinite() || !height.isFinite() ||
            width < 0.0 || height < 0.0 || !outerClip.hasValidGeometry()
        ) {
            call.reject("setBounds has invalid page or outer clip geometry")
            return
        }
        activity.runOnUiThread {
            val identity = requireActiveIdentity(call, "setBounds") ?: return@runOnUiThread
            val surface = ownedSurface(call, id, identity, "setBounds")
                ?: return@runOnUiThread
            val d = density()
            val lp = FrameLayout.LayoutParams((width * d).toInt(), (height * d).toInt())
            lp.leftMargin = (x * d).toInt()
            lp.topMargin = (y * d).toInt()
            surface.x = x
            surface.y = y
            surface.outerClip = outerClip
            val current = surface.container.layoutParams as? FrameLayout.LayoutParams
            if (
                current == null || current.width != lp.width || current.height != lp.height ||
                current.leftMargin != lp.leftMargin || current.topMargin != lp.topMargin
            ) {
                surface.container.layoutParams = lp
            }
            applyGeometry(surface, d)
            call.resolve()
        }
    }

    @PluginMethod
    fun setOcclusionRects(call: PluginCall) {
        val id = call.getString("id") ?: run {
            call.reject("setOcclusionRects requires an id")
            return
        }
        val rawRects = call.getArray("rects") ?: run {
            call.reject("setOcclusionRects requires a rects array")
            return
        }
        val rects = ArrayList<HostOcclusionRect>(rawRects.length())
        for (index in 0 until rawRects.length()) {
            val raw = rawRects.optJSONObject(index) ?: run {
                call.reject("setOcclusionRects rect $index must be an object")
                return
            }
            val x = raw.optDouble("x", Double.NaN)
            val y = raw.optDouble("y", Double.NaN)
            val width = raw.optDouble("width", Double.NaN)
            val height = raw.optDouble("height", Double.NaN)
            val cornerRadius = raw.optDouble("cornerRadius", 0.0)
            if (
                !x.isFinite() ||
                !y.isFinite() ||
                !width.isFinite() ||
                !height.isFinite() ||
                !cornerRadius.isFinite() ||
                width < 0.0 ||
                height < 0.0 ||
                cornerRadius < 0.0
            ) {
                call.reject("setOcclusionRects rect $index has invalid geometry")
                return
            }
            rects.add(HostOcclusionRect(x, y, width, height, cornerRadius))
        }
        activity.runOnUiThread {
            val identity = requireActiveIdentity(call, "setOcclusionRects") ?: return@runOnUiThread
            val surface = ownedSurface(call, id, identity, "setOcclusionRects")
                ?: return@runOnUiThread
            surface.occlusions = rects
            applyOcclusions(surface, density())
            // A below-host page takes input only once the host has said where its chrome is.
            surface.container.hostRectsReceived = true
            call.resolve()
        }
    }

    @PluginMethod
    fun navigate(call: PluginCall) {
        val id = call.getString("id")
        val url = call.getString("url")
        if (id == null || url == null) {
            call.reject("navigate requires an id and a url")
            return
        }
        activity.runOnUiThread {
            val identity = requireActiveIdentity(call, "navigate") ?: return@runOnUiThread
            val surface = ownedSurface(call, id, identity, "navigate")
                ?: return@runOnUiThread
            if (surface.policy.manualSignIn && !admitsSignInAddress(url)) {
                call.reject("This HTTPS page cannot open in the protected sign-in surface", "INVALID_REQUEST")
                return@runOnUiThread
            }
            surface.requestedUrl = url
            // A sign-in page that refuses WebViews is reported instead of showing its error page.
            if (BrowserPageHandoffs.identityProvider(url) == null) {
                loadForHost(id, surface) { loadAsked(id, surface, url, true) }
            } else {
                loadAsked(id, surface, url, true)
            }
            call.resolve()
        }
    }

    @PluginMethod
    fun reloadSurface(call: PluginCall) {
        val id = call.getString("id") ?: run {
            call.reject("reloadSurface requires an id")
            return
        }
        activity.runOnUiThread {
            val identity = requireActiveIdentity(call, "reloadSurface") ?: return@runOnUiThread
            val surface = ownedSurface(call, id, identity, "reloadSurface")
                ?: return@runOnUiThread
            loadForHost(id, surface) {
                val stopped = surface.insecureOnly?.address ?: surface.movedTooOften
                surface.blockRetried = true
                if (stopped == null) surface.webView.reload() else loadAsked(id, surface, stopped, true)
            }
            call.resolve()
        }
    }

    @PluginMethod
    fun stopLoading(call: PluginCall) {
        val id = call.getString("id") ?: run {
            call.reject("stopLoading requires an id")
            return
        }
        activity.runOnUiThread {
            val identity = requireActiveIdentity(call, "stopLoading") ?: return@runOnUiThread
            val surface = ownedSurface(call, id, identity, "stopLoading")
                ?: return@runOnUiThread
            revokeLogin(surface)
            surface.login?.committedUrl = null
            surface.historyObservation = null
            surface.webView.stopLoading()
            endAsked(surface)
            // A navigation stopped before it commits never finishes, so its approval ends here.
            surface.gate.settle(null)
            // onPageFinished may not follow a stop (or may name an address that never
            // committed), so the host is told to re-read state and clear its loading line.
            if (isLive(surface)) notifyListeners("navigationChanged", surfaceState(id, surface))
            call.resolve()
        }
    }

    @PluginMethod
    fun goBack(call: PluginCall) {
        val id = call.getString("id") ?: run {
            call.reject("goBack requires an id")
            return
        }
        activity.runOnUiThread {
            val identity = requireActiveIdentity(call, "goBack") ?: return@runOnUiThread
            val surface = ownedSurface(call, id, identity, "goBack") ?: return@runOnUiThread
            if (surface.webView.canGoBack()) {
                loadForHost(id, surface) {
                    approveHistoryStep(surface, -1)
                    surface.webView.goBack()
                }
            }
            call.resolve()
        }
    }

    /** Trusted host primitive; task authorization and preview belong to the caller. */
    @PluginMethod
    fun observeHistory(call: PluginCall) {
        val id = call.getString("id") ?: run {
            call.reject("observeHistory requires an id", "INVALID_REQUEST")
            return
        }
        activity.runOnUiThread {
            val identity = requireActiveIdentity(call, "observeHistory") ?: return@runOnUiThread
            val surface = controlledSurface(call, id, identity, "observeHistory") ?: return@runOnUiThread
            surface.historyObservation = null
            if (!historyReady(surface)) {
                call.reject("The native page is unavailable for history observation", "UNAVAILABLE")
                return@runOnUiThread
            }
            val history = surface.webView.copyBackForwardList()
            val observation = HistoryObservation(UUID.randomUUID().toString(), surface.pageRevision,
                history.currentIndex, historyUrls(surface.webView), android.os.SystemClock.elapsedRealtime() + 30_000)
            surface.historyObservation = observation
            val destinations = org.json.JSONArray()
            for ((direction, offset) in listOf("back" to -1, "forward" to 1)) {
                val index = history.currentIndex + offset
                if (index < 0 || index >= history.size) continue
                val entry = history.getItemAtIndex(index)
                if (!BrowserWebOrigin.sameOrigin(surface.webView.url, entry.url)) continue
                destinations.put(JSObject().apply {
                    put("reference", "${observation.reference}:$direction")
                    put("direction", direction)
                    put("url", entry.url)
                    put("title", entry.title ?: "")
                })
            }
            call.resolve(JSObject().apply { put("destinations", destinations) })
        }
    }

    @PluginMethod
    fun navigateHistory(call: PluginCall) {
        val id = call.getString("id")
        val reference = call.getString("reference")
        if (id == null || reference == null) {
            call.reject("navigateHistory requires an observed reference", "INVALID_REQUEST")
            return
        }
        activity.runOnUiThread {
            val identity = requireActiveIdentity(call, "navigateHistory") ?: return@runOnUiThread
            val surface = controlledSurface(call, id, identity, "navigateHistory") ?: return@runOnUiThread
            val observed = surface.historyObservation
            val history = surface.webView.copyBackForwardList()
            val offset = when (reference) {
                "${observed?.reference}:back" -> -1
                "${observed?.reference}:forward" -> 1
                else -> 0
            }
            val current = observed != null && offset != 0 && historyReady(surface) &&
                observed.expiresAt >= android.os.SystemClock.elapsedRealtime() &&
                observed.revision == surface.pageRevision && observed.index == history.currentIndex &&
                observed.urls == historyUrls(surface.webView) &&
                observed.index + offset in 0 until history.size &&
                BrowserWebOrigin.sameOrigin(surface.webView.url, history.getItemAtIndex(observed.index + offset).url)
            when (BrowserSurfaceRequests.historyRefusal(surface.dialogs.size() > 0, current)) {
                // The observation stays: answering the dialog may leave the page where it was.
                "DIALOG_OPEN" -> {
                    call.reject("The page is waiting on a dialog; answer it before navigating history", "DIALOG_OPEN")
                    return@runOnUiThread
                }
                "STALE_REF" -> {
                    surface.historyObservation = null
                    call.reject("Native history changed or is unavailable; observe again", "STALE_REF")
                    return@runOnUiThread
                }
            }
            // Consume before dispatch: even a lost reply cannot repeat this effect.
            surface.historyObservation = null
            val control = surface.control ?: run {
                call.reject("Exact history navigation requires isolated page control", "UNSUPPORTED")
                return@runOnUiThread
            }
            val revision = surface.pageRevision
            val url = surface.webView.url
            // WebView.goBackOrForward skips entries without activation. The isolated
            // world's History API traverses the observed adjacent entry exactly.
            control.execute(call, JSObject().apply {
                put("subaction", "native-history")
                put("offset", offset)
                put("url", url)
                put("length", history.size)
            }, null) {
                activeOwners.isActive(identity) && surfaces[id] === surface && historyReady(surface) &&
                    surface.pageRevision == revision && surface.webView.url == url
            }
        }
    }

    @PluginMethod
    fun answerDialog(call: PluginCall) {
        val id = call.getString("id")
        val dialogId = call.getString("dialogId")
        val accept = call.getBoolean("accept")
        val text = call.getString("text")
        if (id == null || dialogId == null || accept == null) {
            call.reject("answerDialog requires an id, a dialogId and accept", "INVALID_REQUEST")
            return
        }
        if (text != null && text.length > BrowserPageHandoffs.MAX_TEXT) {
            call.reject("answerDialog text is too long", "INVALID_REQUEST")
            return
        }
        activity.runOnUiThread {
            val identity = requireActiveIdentity(call, "answerDialog") ?: return@runOnUiThread
            val surface = ownedSurface(call, id, identity, "answerDialog") ?: return@runOnUiThread
            val result = surface.dialogs.take(dialogId) ?: run {
                call.reject("This dialog is no longer open", "DIALOG_CLOSED")
                return@runOnUiThread
            }
            when {
                !accept -> result.cancel()
                result is JsPromptResult -> result.confirm(text ?: "")
                else -> result.confirm()
            }
            if (dialogId == surface.leaveDialog) {
                surface.leaveDialog = null
                if (!accept) endAsked(surface)
            }
            call.resolve()
        }
    }

    /** Answers a `fileChooserRequested` file input: `open` shows the system picker, otherwise no files. */
    @PluginMethod
    fun answerFileChooser(call: PluginCall) {
        val id = call.getString("id")
        val requestId = call.getString("requestId")
        val open = call.getBoolean("open")
        if (id == null || requestId == null || open == null) {
            call.reject("answerFileChooser requires an id, a requestId and open", "INVALID_REQUEST")
            return
        }
        activity.runOnUiThread {
            val identity = requireActiveIdentity(call, "answerFileChooser") ?: return@runOnUiThread
            val surface = ownedSurface(call, id, identity, "answerFileChooser") ?: return@runOnUiThread
            val held = surface.holds.file(requestId) ?: run {
                call.reject("This file request is no longer open", "FILE_CHOOSER_CLOSED")
                return@runOnUiThread
            }
            if (open && pickerFor != null) {
                call.reject("Another file picker is open", "FILE_CHOOSER_BUSY")
                return@runOnUiThread
            }
            if (!open) {
                surface.holds.takeFile(requestId)
                held.callback.onReceiveValue(null)
                call.resolve()
                return@runOnUiThread
            }
            val picker = Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
                .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, held.multiple)
            if (held.acceptTypes.isNotEmpty()) picker.putExtra(Intent.EXTRA_MIME_TYPES, held.acceptTypes.toTypedArray())
            pickerFor = surface to requestId
            try {
                filePicker?.launch(picker) ?: throw IllegalStateException("The file picker is not registered")
                call.resolve()
            } catch (error: RuntimeException) {
                // error-policy:J1 No picker means no files, never a stuck page.
                pickerFor = null
                surface.holds.takeFile(requestId)
                held.callback.onReceiveValue(null)
                call.reject("No file picker is available", "FILE_CHOOSER_UNAVAILABLE", error)
            }
        }
    }

    /**
     * Answers a `sitePermissionRequested` request once. A grant first asks Android for any runtime
     * permission the host app still lacks for its kinds; the page is granted only if Android allowed
     * them all and it is still at the requesting origin, else denied. Resolves `{ granted, outcome }`
     * ([BrowserSurfaceRequests.sitePermissionOutcome]).
     */
    @PluginMethod
    fun answerSitePermission(call: PluginCall) {
        val id = call.getString("id")
        val requestId = call.getString("requestId")
        val grant = call.getBoolean("grant")
        if (id == null || requestId == null || grant == null) {
            call.reject("answerSitePermission requires an id, a requestId and grant", "INVALID_REQUEST")
            return
        }
        activity.runOnUiThread {
            val identity = requireActiveIdentity(call, "answerSitePermission") ?: return@runOnUiThread
            val surface = ownedSurface(call, id, identity, "answerSitePermission") ?: return@runOnUiThread
            if (surface.holds.permissions.get(requestId) == null ||
                androidPermissionAsks.any { it.surface === surface && it.requestId == requestId }) {
                call.reject("This permission request is no longer open", "SITE_PERMISSION_CLOSED")
                return@runOnUiThread
            }
            val ask = AndroidPermissionAsk(call, id, surface, requestId)
            if (!grant) {
                finishSitePermission(ask, grant = false)
            } else {
                androidPermissionAsks.addLast(ask)
                if (androidPermissionAsks.size == 1) askAndroidNext()
            }
        }
    }

    /**
     * Shows Android's runtime permission dialog for the first waiting grant, or finishes it at once
     * when nothing is missing or no dialog can be shown, then moves on to the next.
     */
    private fun askAndroidNext() {
        while (true) {
            val ask = androidPermissionAsks.firstOrNull() ?: return
            val missing = ask.surface.holds.permissions.get(ask.requestId)?.let { androidPermissionsToAsk(it.kinds) }.orEmpty()
            if (missing.isNotEmpty()) try {
                androidPermissionPrompt?.launch(missing.toTypedArray())
                    ?: throw IllegalStateException("The permission prompt is not registered")
                return
            } catch (error: RuntimeException) {
                // error-policy:J1 No Android dialog means Android did not allow it; the page is denied.
                Log.w(TAG, "Could not ask Android for site permissions", error)
            }
            androidPermissionAsks.removeFirstOrNull()
            finishSitePermission(ask)
        }
    }

    /**
     * Answers [ask]'s page once: granted when [grant] holds, Android allows every kind and the page is
     * still at the requesting origin. A request the page withdrew, or that navigating, hiding or closing
     * ended while Android asked, was already denied; it resolves `ended` and is never granted. A camera
     * or microphone grant lets this page play media without a gesture, as Chrome does while a page
     * captures; the next page start (WebView's `onPageStarted`) restores the gesture requirement.
     * Blink fixes the requirement into each media element when it is created, so only elements
     * the page creates after the grant play on their own. The setting is changed before the grant is
     * answered, but WebSettings reach the renderer by an asynchronous preferences sync that does not
     * wait for the permission response, so elements made in the page's `getUserMedia` handler play
     * on their own only as best effort (observed to on WebView 124).
     */
    private fun finishSitePermission(ask: AndroidPermissionAsk, grant: Boolean = true) {
        val surface = ask.surface
        val held = if (surfaces[ask.id] === surface) surface.holds.permissions.take(ask.requestId) else null
        val outcome = BrowserSurfaceRequests.sitePermissionOutcome(
            held = held != null,
            grant = grant,
            samePage = held != null && isLive(surface) && BrowserWebOrigin.of(surface.webView.url) == held.origin,
            missing = held != null && androidPermissionsToAsk(held.kinds).isNotEmpty(),
            androidAnswered = ask.androidAnswered,
        )
        val granted = outcome == "granted"
        if (held != null && granted && BrowserSurfaceRequests.capturesMedia(held.kinds)) {
            surface.webView.settings.mediaPlaybackRequiresUserGesture = false
        }
        held?.answer(if (granted) held.kinds.toSet() else emptySet())
        ask.call.resolve(JSObject().apply {
            put("granted", granted)
            put("outcome", outcome)
        })
    }

    /**
     * Saves the `downloadRequested` file the host confirmed with the person to Downloads, with the
     * surface's own cookie for the page's exact origin. Resolves once started; `downloadFinished` follows.
     */
    @PluginMethod
    fun saveDownload(call: PluginCall) {
        val id = call.getString("id")
        val requestId = call.getString("requestId")
        if (id == null || requestId == null) {
            call.reject("saveDownload requires an id and a requestId", "INVALID_REQUEST")
            return
        }
        activity.runOnUiThread {
            // Checked here, inside the task that uses BrowserDownloads, so lint sees the guard.
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
                call.reject("Saving downloads needs Android 10", "UNSUPPORTED")
                return@runOnUiThread
            }
            val identity = requireActiveIdentity(call, "saveDownload") ?: return@runOnUiThread
            val surface = controlledSurface(call, id, identity, "saveDownload") ?: return@runOnUiThread
            val held = surface.holds.takeDownload(requestId) ?: run {
                call.reject("This download is no longer waiting", "DOWNLOAD_NOT_PENDING")
                return@runOnUiThread
            }
            // A blob: body lives only in the page; capturing it is the tab host's job.
            if (held.url.regionMatches(0, "blob:", 0, 5, ignoreCase = true)) {
                call.reject("This file exists only inside the page and cannot be saved here", "DOWNLOAD_UNSUPPORTED")
                return@runOnUiThread
            }
            val saver = downloads ?: BrowserDownloads(context, BrowserDownloads.Config(DOWNLOAD_PREFS, false)).also { downloads = it }
            if (!saver.savable(held.url)) {
                call.reject("This download address cannot be saved here", "DOWNLOAD_UNSUPPORTED")
                return@runOnUiThread
            }
            val cookies = if (surface.profileName == null) CookieManager.getInstance()
                else WebViewCompat.getProfile(surface.webView).cookieManager
            val source = BrowserDownloads.Source(id, false, held.pageOrigin, { cookies.getCookie(held.url) }, held.userAgent)
            var stop: Runnable? = null
            var finished = false
            stop = saver.save(source, held.url, held.download.fileName, held.download.mimeType) { saved ->
                finished = true
                stop?.let { surface.hostSaves.remove(it) }
                // A surface closed or replaced meanwhile has nobody to tell.
                if (surfaces[id] !== surface || !isLive(surface)) return@save
                notifyListeners("downloadFinished", surfaceEvent(id, surface).apply {
                    put("requestId", requestId)
                    put("status", if (saved == null) "failed" else "saved")
                    put("fileName", held.download.fileName)
                    put("mimeType", held.download.mimeType)
                })
            }
            if (!finished) stop?.let { surface.hostSaves.add(it) }
            call.resolve()
        }
    }

    /**
     * Opens the website whose sign-in page the surface refused (`identityProviderRequested`) in the
     * person's browser. The address stays native: the host names only the request.
     */
    @PluginMethod
    fun openIdentityProvider(call: PluginCall) {
        val id = call.getString("id")
        val requestId = call.getString("requestId")
        if (id == null || requestId == null) {
            call.reject("openIdentityProvider requires an id and a requestId", "INVALID_REQUEST")
            return
        }
        activity.runOnUiThread {
            val identity = requireActiveIdentity(call, "openIdentityProvider") ?: return@runOnUiThread
            val surface = ownedSurface(call, id, identity, "openIdentityProvider") ?: return@runOnUiThread
            val pending = surface.pendingIdentityProvider?.takeIf { it.first == requestId } ?: run {
                call.reject("This sign-in page is no longer waiting", "IDENTITY_PROVIDER_NOT_PENDING")
                return@runOnUiThread
            }
            if (blockedAddress(surface) != null) {
                call.reject("This page cannot open in another browser", "PAGE_NOT_OPENABLE")
                return@runOnUiThread
            }
            if (pending.second != null) surface.pendingIdentityProvider = null
            openInBrowser(call, id, surface, pending.second, "IDENTITY_BROWSER")
        }
    }

    // spec/os/browser/surface/pageRequests.md, "The page I see or the one that failed opens in one named other browser only when I choose, and its closing is reported"
    @PluginMethod
    fun openPageInBrowser(call: PluginCall) {
        val id = call.getString("id") ?: run {
            call.reject("openPageInBrowser requires an id", "INVALID_REQUEST")
            return
        }
        activity.runOnUiThread {
            val identity = requireActiveIdentity(call, "openPageInBrowser") ?: return@runOnUiThread
            val surface = ownedSurface(call, id, identity, "openPageInBrowser") ?: return@runOnUiThread
            val waiting = surface.pendingIdentityProvider
            val page = if (waiting == null) shownUrl(surface) ?: surface.askedUrl else waiting.second
            openInBrowser(call, id, surface, BrowserSurfaceRequests.openableAddress(page, if (waiting == null) surface.insecureOnly?.address else null,
                blockedAddress(surface) != null, bridge.webView.url), "BROWSER")
        }
    }

    private fun besideTheApp(): Set<String> =
        activity.packageManager.queryIntentServices(Intent(CustomTabsService.ACTION_CUSTOM_TABS_CONNECTION), 0)
            .mapNotNull { it.serviceInfo?.packageName }.toSet()

    private fun otherBrowser(): String? {
        // Browsers answer any https address; an app that claims only certain sites does not.
        val anyPage = Intent(Intent.ACTION_VIEW, Uri.parse("https://")).addCategory(Intent.CATEGORY_BROWSABLE)
        val packages = activity.packageManager
        return BrowserSurfaceRequests.identityBrowser(activity.packageName,
            packages.resolveActivity(anyPage, PackageManager.MATCH_DEFAULT_ONLY)?.activityInfo?.packageName,
            packages.queryIntentActivities(anyPage, PackageManager.MATCH_ALL).map { it.activityInfo.packageName }, besideTheApp())
    }

    // spec/os/browser/surface/pageRequests.md, "Each open says whether its closing will be reported, and only a browser that opens beside or over the app is waited for"
    private fun openInBrowser(call: PluginCall, id: String, surface: Surface, address: String?, code: String) {
        if (address == null) {
            call.reject("This page cannot open in another browser", "PAGE_NOT_OPENABLE")
            return
        }
        val browser = otherBrowser() ?: run {
            call.reject("No other browser on this device opens this page", "${code}_UNAVAILABLE")
            return
        }
        val beside = browser in besideTheApp()
        val intent = if (beside) {
            val window = activity.window.decorView
            CustomTabsIntent.Builder()
                .setInitialActivityHeightPx(window.height, CustomTabsIntent.ACTIVITY_HEIGHT_FIXED)
                .setInitialActivityWidthPx(window.width / 2)
                .setActivitySideSheetBreakpointDp(SIDE_SHEET_BREAKPOINT_DP)
                .setActivitySideSheetPosition(CustomTabsIntent.ACTIVITY_SIDE_SHEET_POSITION_END)
                .build().intent.setData(Uri.parse(address))
        } else {
            Intent(Intent.ACTION_VIEW, Uri.parse(address)).addCategory(Intent.CATEGORY_BROWSABLE).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        intent.setPackage(browser)
        var tab: ActivityResultLauncher<Intent>? = null
        if (beside) {
            tab = activity.activityResultRegistry.register(
                "eliza-surface-browser-${browserSerial++}", ActivityResultContracts.StartActivityForResult(),
            ) { tab?.let { browserClosed(it, id, surface) } }
        }
        try {
            tab?.launch(intent) ?: activity.startActivity(intent)
            tab?.let(openBrowsers::add)
            call.resolve(JSObject().apply {
                put("status", "dispatched")
                put("reportsClosing", beside)
            })
        } catch (error: android.content.ActivityNotFoundException) {
            // error-policy:J1 The browser may disappear between resolution and launch.
            tab?.unregister()
            call.reject("No other browser on this device opens this page", "${code}_UNAVAILABLE", error)
        } catch (error: SecurityException) {
            // error-policy:J1 Never broaden permissions to reach a browser.
            tab?.unregister()
            call.reject("Android prevented opening this page", "${code}_DENIED", error)
        }
    }

    private fun browserClosed(tab: ActivityResultLauncher<Intent>, id: String, surface: Surface) {
        if (!openBrowsers.remove(tab)) return
        tab.unregister()
        if (surfaces[id] === surface && isLive(surface)) notifyListeners("browserClosed", surfaceEvent(id, surface))
    }

    // spec/os/browser/surface/commands.md, "A page keeps the text size it was created with or last given, its sound changes only as the app asks, and leaving full screen is reported once"
    private fun textZoom(raw: Any?): Int? {
        val percent = (raw as? Number)?.toDouble() ?: return null
        return percent.toInt().takeIf { it.toDouble() == percent && it in BrowserSurfaceRequests.TEXT_ZOOM }
    }

    private fun onOwnedSurface(call: PluginCall, operation: String, act: (String, Surface) -> Unit) {
        val id = call.getString("id") ?: run {
            call.reject("$operation requires an id")
            return
        }
        activity.runOnUiThread {
            val identity = requireActiveIdentity(call, operation) ?: return@runOnUiThread
            val surface = ownedSurface(call, id, identity, operation) ?: return@runOnUiThread
            act(id, surface)
        }
    }

    @PluginMethod
    fun exitFullscreen(call: PluginCall) = onOwnedSurface(call, "exitFullscreen") { _, surface ->
        endFullscreen(surface)
        call.resolve()
    }

    @PluginMethod
    fun setTextZoom(call: PluginCall) {
        val percent = textZoom(call.data.opt("percent")) ?: run {
            call.reject("setTextZoom requires a whole percent from 50 to 300", "INVALID_REQUEST")
            return
        }
        onOwnedSurface(call, "setTextZoom") { _, surface ->
            surface.webView.settings.textZoom = percent
            call.resolve()
        }
    }

    @PluginMethod
    fun setMuted(call: PluginCall) {
        val muted = call.getBoolean("muted") ?: run {
            call.reject("setMuted requires muted", "INVALID_REQUEST")
            return
        }
        onOwnedSurface(call, "setMuted") { _, surface ->
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.MUTE_AUDIO)) {
                call.reject("This WebView cannot mute a page", "UNSUPPORTED")
            } else {
                WebViewCompat.setAudioMuted(surface.webView, muted)
                surface.muted = muted
                call.resolve()
            }
        }
    }

    @PluginMethod
    fun getEngineState(call: PluginCall) {
        activity.runOnUiThread {
            val engine = WebViewCompat.getCurrentWebViewPackage(activity)
            call.resolve(JSObject().apply {
                put("packageName", engine?.packageName ?: JSObject.NULL)
                put("version", engine?.versionName ?: JSObject.NULL)
                put("multiProfile", WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE))
                put("isolatedWorlds", SurfaceControlChannel.supported())
                put("mute", WebViewFeature.isFeatureSupported(WebViewFeature.MUTE_AUDIO))
            })
        }
    }

    @PluginMethod
    fun openExternalLink(call: PluginCall) {
        val id = call.getString("id")
        val url = call.getString("url")
        if (id == null || url == null) {
            call.reject("openExternalLink requires an id and a url", "INVALID_REQUEST")
            return
        }
        activity.runOnUiThread {
            val identity = requireActiveIdentity(call, "openExternalLink") ?: return@runOnUiThread
            val surface = ownedSurface(call, id, identity, "openExternalLink") ?: return@runOnUiThread
            if (surface.pendingExternalLink != url) {
                call.reject("Only the link the person just tapped can open another app", "EXTERNAL_LINK_NOT_PENDING")
                return@runOnUiThread
            }
            surface.pendingExternalLink = null
            // A fresh implicit Intent: never the page's component, selector, flags or extras.
            val intent = try {
                val uri = android.net.Uri.parse(url)
                when (uri.scheme?.lowercase()) {
                    "mailto", "sms", "smsto" -> Intent(Intent.ACTION_SENDTO, uri)
                    "tel" -> Intent(Intent.ACTION_DIAL, uri)
                    "geo", "market" -> Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE)
                    else -> {
                        val parsed = Intent.parseUri(url, Intent.URI_INTENT_SCHEME)
                        Intent(Intent.ACTION_VIEW, parsed.data).addCategory(Intent.CATEGORY_BROWSABLE).apply {
                            parsed.`package`?.let { setPackage(it) }
                        }
                    }
                }
            } catch (error: java.net.URISyntaxException) {
                // error-policy:J1 A malformed link never opens anything.
                call.reject("This link cannot open another app", "EXTERNAL_LINK_INVALID", error)
                return@runOnUiThread
            }
            val resolved = intent.resolveActivity(activity.packageManager)
            if (resolved == null || resolved.packageName == activity.packageName) {
                call.reject("No app on this device opens this link", "EXTERNAL_APP_UNAVAILABLE")
                return@runOnUiThread
            }
            try {
                activity.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                call.resolve(JSObject().apply { put("status", "dispatched") })
            } catch (error: android.content.ActivityNotFoundException) {
                // error-policy:J1 The app may disappear between resolution and launch.
                call.reject("No app on this device opens this link", "EXTERNAL_APP_UNAVAILABLE", error)
            } catch (error: SecurityException) {
                // error-policy:J1 Never broaden permissions to reach another app.
                call.reject("Android prevented opening this link", "EXTERNAL_LINK_DENIED", error)
            }
        }
    }

    @PluginMethod
    fun goForward(call: PluginCall) {
        val id = call.getString("id") ?: run {
            call.reject("goForward requires an id")
            return
        }
        activity.runOnUiThread {
            val identity = requireActiveIdentity(call, "goForward") ?: return@runOnUiThread
            val surface = ownedSurface(call, id, identity, "goForward") ?: return@runOnUiThread
            if (surface.webView.canGoForward()) {
                loadForHost(id, surface) {
                    approveHistoryStep(surface, 1)
                    surface.webView.goForward()
                }
            }
            call.resolve()
        }
    }

    /** A history move the host asked for may reload its entry from the network. */
    private fun approveHistoryStep(surface: Surface, step: Int) {
        val history = surface.webView.copyBackForwardList()
        history.getItemAtIndex(history.currentIndex + step)?.url?.let(surface.gate::approve)
    }

    /**
     * Purges profiles: one key at once (sign-out), every keyed profile idle for at least
     * `idleMs` that no open surface uses, or (`all: true`) every keyed and ephemeral profile of
     * any owner. Surfaces on a purged profile close first. `profileKey` and `all` resolve after the
     * cookies are removed, with `clean` true when no purged profile still holds a cookie.
     */
    @PluginMethod
    fun purgeProfiles(call: PluginCall) {
        val key = call.getString("profileKey")
        val idle = (call.data.opt("idleMs") as? Number)?.toDouble()
        val all = call.data.opt("all") == true
        if (listOf(key != null, idle != null, all).count { it } != 1 ||
            (key != null && !BrowserProfilePolicy.validKey(key)) ||
            (idle != null && (!idle.isFinite() || !BrowserProfilePolicy.validIdle(idle.toLong())))) {
            call.reject("purgeProfiles requires one of a profileKey, an idleMs of at least one hour, or all: true", "INVALID_REQUEST")
            return
        }
        activity.runOnUiThread {
            val identity = requireActiveIdentity(call, "purgeProfiles") ?: return@runOnUiThread
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
                call.resolve(JSObject().apply { put("purged", 0); if (idle == null) put("clean", true) })
                return@runOnUiThread
            }
            val store = ProfileStore.getInstance()
            if (idle == null) {
                val closing = if (all) BrowserProfilePolicy.surfaceProfiles(store.allProfileNames)
                    else listOf(keyedProfileName(identity.owner, key!!))
                closing.forEach(::closeProfileSurfaces)
                val names = closing.filter(store.allProfileNames::contains)
                if (names.isEmpty()) {
                    call.resolve(JSObject().apply { put("purged", 0); put("clean", true) })
                    return@runOnUiThread
                }
                var pending = names.size
                var clean = true
                val cleared: (Boolean) -> Unit = { empty ->
                    clean = clean && empty
                    pending -= 1
                    if (pending == 0) call.resolve(JSObject().apply { put("purged", names.size); put("clean", clean) })
                }
                for (name in names) {
                    if (BrowserProfilePolicy.keyed(name)) purgeKeyedProfile(name, cleared) else retireProfile(name, cleared)
                }
                return@runOnUiThread
            }
            var purged = 0
            val now = System.currentTimeMillis()
            for (name in store.allProfileNames) {
                if (!BrowserProfilePolicy.keyed(name) || surfaces.values.any { it.profileName == name }) continue
                val used = if (profilePrefs.contains("used:$name")) profilePrefs.getLong("used:$name", 0) else null
                if (!BrowserProfilePolicy.expired(used, now, idle.toLong())) continue
                purgeKeyedProfile(name)
                purged += 1
            }
            call.resolve(JSObject().apply { put("purged", purged) })
        }
    }

    @PluginMethod
    fun readPage(call: PluginCall) {
        val id = call.getString("id") ?: run {
            call.reject("readPage requires an id")
            return
        }
        val selector = call.getString("selector") ?: "body"
        if (selector.isBlank() || selector.length > 2048) {
            call.reject("readPage requires a nonempty selector of at most 2048 characters")
            return
        }
        activity.runOnUiThread {
            val identity = requireActiveIdentity(call, "readPage") ?: return@runOnUiThread
            val surface = controlledSurface(call, id, identity, "readPage") ?: return@runOnUiThread
            if (!surface.foregrounded || surface.webView.progress < 100 || pageFailure(surface) != null) {
                call.reject(pageFailure(surface) ?: "The native page is hidden or still loading")
                return@runOnUiThread
            }
            val revision = surface.pageRevision
            val url = surface.webView.url
            var settled = false
            val timeout = Runnable {
                if (!settled) {
                    settled = true
                    call.reject("Native page read timed out")
                }
            }
            surface.webView.postDelayed(timeout, 5000)
            try {
                surface.webView.evaluateJavascript("($pageReader)(${JSONObject.quote(selector)})") { raw ->
                    if (settled) return@evaluateJavascript
                    settled = true
                    surface.webView.removeCallbacks(timeout)
                    if (!activeOwners.isActive(identity) || surfaces[id] !== surface || surface.disposed ||
                        !surface.foregrounded || surface.pageRevision != revision || surface.webView.url != url) {
                        call.reject("Native page changed while reading; discard this result")
                        return@evaluateJavascript
                    }
                    try {
                        val result = JSObject(raw)
                        if (result.has("error")) call.reject(result.getString("error"))
                        else call.resolve(result)
                    } catch (error: Exception) {
                        call.reject("Native page returned an invalid read result", error)
                    }
                }
            } catch (error: Exception) {
                settled = true
                surface.webView.removeCallbacks(timeout)
                call.reject("Native page read failed", error)
            }
        }
    }

    @PluginMethod
    fun controlPage(call: PluginCall) {
        val id = call.getString("id")
        val command = call.getObject("command")
        if (id == null || command == null || command.optString("subaction") !in setOf("snapshot", "click", "fill", "select", "scroll", "follow", "guide")) {
            call.reject("controlPage requires a surface and a fixed page command", "INVALID_REQUEST")
            return
        }
        activity.runOnUiThread {
            val identity = requireActiveIdentity(call, "controlPage") ?: return@runOnUiThread
            val surface = controlledSurface(call, id, identity, "controlPage") ?: return@runOnUiThread
            val control = surface.control ?: run {
                call.reject("This WebView provider does not support isolated page control", "UNSUPPORTED")
                return@runOnUiThread
            }
            val revision = surface.pageRevision
            val url = surface.webView.url
            // Removing host annotations remains possible after Home or Pause.
            // This exception never admits page reads, input or new guidance.
            val cleanup = command.optString("subaction") == "guide" &&
                command.optJSONObject("guidance")?.optString("kind") in setOf("hide", "pause")
            control.execute(call, command, call.getString("documentId")) {
                activeOwners.isActive(identity) && surfaces[id] === surface && !surface.disposed &&
                    (cleanup || (activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) &&
                    surface.foregrounded && !surface.paused && surface.webView.progress == 100 &&
                    pageFailure(surface) == null)) &&
                    surface.pageRevision == revision && surface.webView.url == url
            }
        }
    }

    @PluginMethod
    fun presentSurface(call: PluginCall) {
        val id = call.getString("id")
        activity.runOnUiThread {
            val identity = requireActiveIdentity(call, "presentSurface") ?: return@runOnUiThread
            val owner = identity.owner
            val selected = id?.let {
                ownedSurface(call, it, identity, "presentSurface")
                    ?: return@runOnUiThread
            }
            for ((surfaceId, surface) in surfaces) {
                if (surface.owner == owner) {
                    if (surface !== selected) {
                        surface.control?.interrupt("The native page was hidden")
                        revokeLogin(surface)
                        closeRequests(surfaceId, surface)
                        surface.historyObservation = null
                    }
                    surface.container.visibility = View.GONE
                    surface.foregrounded = false
                }
            }
            selected?.let { surface ->
                (surface.container.parent as? ViewGroup)?.let { host ->
                    raiseSurface(host, surface.container, hostBranch(host, bridge.webView), ::ensureInputRouter)
                }
                surface.container.visibility = View.VISIBLE
                surface.foregrounded = true
                surface.login?.fields?.retry()
            }
            call.resolve()
        }
    }

    /**
     * Calls WebView.onPause() on one surface: Chromium treats the page as hidden, so it
     * stops drawing, requestAnimationFrame and CSS animations, and throttles timers, even
     * while the view is shown. JavaScript, history and page state stay. Visibility is
     * unchanged: presentSurface does not resume a paused page. WebView.pauseTimers() is
     * not used, because it is process-wide and would also freeze the host WebView.
     */
    @PluginMethod
    fun pauseSurface(call: PluginCall) = setSurfacePaused(call, true)

    /** Calls WebView.onResume() on a surface that pauseSurface paused. */
    @PluginMethod
    fun resumeSurface(call: PluginCall) = setSurfacePaused(call, false)

    private fun setSurfacePaused(call: PluginCall, paused: Boolean) {
        val operation = if (paused) "pauseSurface" else "resumeSurface"
        val id = call.getString("id") ?: run {
            call.reject("$operation requires an id")
            return
        }
        activity.runOnUiThread {
            val identity = requireActiveIdentity(call, operation) ?: return@runOnUiThread
            val surface = ownedSurface(call, id, identity, operation) ?: return@runOnUiThread
            if (surface.paused != paused) {
                surface.paused = paused
                if (paused) {
                    revokeLogin(surface)
                    surface.historyObservation = null
                    surface.control?.interrupt("The native page was paused")
                    dismissDialogs(surface)
                    endFullscreen(surface)
                    if (surface.webView.hasFocus()) {
                        activity.getSystemService(android.view.inputmethod.InputMethodManager::class.java)
                            ?.hideSoftInputFromWindow(surface.webView.windowToken, 0)
                    }
                    surface.webView.clearFocus()
                    surface.webView.onPause()
                } else {
                    surface.webView.onResume()
                    surface.login?.fields?.retry()
                }
            }
            call.resolve()
        }
    }

    @PluginMethod
    fun destroySurface(call: PluginCall) {
        val id = call.getString("id") ?: run {
            call.reject("destroySurface requires an id")
            return
        }
        activity.runOnUiThread {
            val identity = requireActiveIdentity(call, "destroySurface") ?: return@runOnUiThread
            val surface = surfaces[id]
            if (surface == null) {
                call.resolve()
                return@runOnUiThread
            }
            if (
                surface.owner != identity.owner ||
                surface.session != identity.session ||
                surface.epoch != identity.epoch
            ) {
                call.reject("destroySurface cannot mutate surface $id owned by another renderer session")
                return@runOnUiThread
            }
            try {
                disposeSurface(id, surface)
                surfaces.remove(id)
                call.resolve()
            } catch (error: RuntimeException) {
                call.reject("destroySurface could not release surface $id", error)
            }
        }
    }

    @PluginMethod
    fun getSurfaceState(call: PluginCall) {
        val id = call.getString("id") ?: run {
            call.reject("getSurfaceState requires an id")
            return
        }
        activity.runOnUiThread {
            val identity = requireActiveIdentity(call, "getSurfaceState") ?: return@runOnUiThread
            val owner = identity.owner
            val session = identity.session
            val result = JSObject()
            val surface = surfaces[id]
            if (
                surface == null || surface.window?.held == true || surface.owner != owner || surface.session != session ||
                surface.epoch != identity.epoch
            ) {
                result.put("exists", false)
                result.put("foregrounded", false)
                result.put("paused", false)
                result.put("currentUrl", JSObject.NULL)
                result.put("process", JSObject.NULL)
                result.put("storage", JSObject.NULL)
                result.put("owner", JSObject.NULL)
                result.put("session", JSObject.NULL)
                result.put("epoch", JSObject.NULL)
                result.put("title", JSObject.NULL)
                result.put("canGoBack", false)
                result.put("canGoForward", false)
                result.put("progress", 0)
                result.put("pageError", JSObject.NULL)
                result.put("securityBlocked", false)
                result.put("insecureOnly", false)
                result.put("textZoom", JSObject.NULL)
                result.put("muted", false)
                result.put("pageScale", JSObject.NULL)
                call.resolve(result)
            } else {
                call.resolve(surfaceState(id, surface))
            }
        }
    }

    @PluginMethod
    fun listSurfaceStates(call: PluginCall) {
        activity.runOnUiThread {
            val identity = requireActiveIdentity(call, "listSurfaceStates") ?: return@runOnUiThread
            val owner = identity.owner
            val session = identity.session
            val surfacesResult = com.getcapacitor.JSArray()
            for ((id, surface) in surfaces) {
                if (
                    surface.window?.held == true || surface.owner != owner || surface.session != session ||
                    surface.epoch != identity.epoch
                ) continue
                surfacesResult.put(surfaceState(id, surface))
            }
            val result = JSObject()
            result.put("surfaces", surfacesResult)
            call.resolve(result)
        }
    }

    @PluginMethod
    fun reconcileOwner(call: PluginCall) {
        val identity = requireIdentity(call, "reconcileOwner") ?: return
        val owner = identity.owner
        val session = identity.session
        val desiredArray = call.getArray("desiredIds") ?: run {
            call.reject("reconcileOwner requires desiredIds")
            return
        }
        val desiredIds = HashSet<String>()
        for (index in 0 until desiredArray.length()) {
            val id = desiredArray.optString(index, "")
            if (id.isBlank()) {
                call.reject("reconcileOwner desiredIds must contain strings")
                return
            }
            desiredIds.add(id)
        }
        activity.runOnUiThread {
            if (!activeOwners.claim(identity)) {
                call.reject("reconcileOwner rejected a retired renderer session")
                return@runOnUiThread
            }
            // Presentation is fenced before fallible cleanup so a stale page
            // cannot remain visible or interactive after its realm is retired.
            for ((surfaceId, surface) in surfaces) {
                if (surface.owner == owner) {
                    surface.historyObservation = null
                    surface.control?.interrupt("The native owner was reconciled")
                    revokeLogin(surface)
                    // Hidden here as by presentSurface, so what the page waits on ends the same way.
                    closeRequests(surfaceId, surface)
                    surface.container.visibility = View.GONE
                    surface.foregrounded = false
                }
            }
            try {
                val staleIds = surfaces.entries
                    .filter { entry ->
                        val surface = entry.value
                        surface.owner == owner &&
                            (surface.session != session ||
                                surface.epoch != identity.epoch ||
                                !desiredIds.contains(surface.window?.takeIf { it.held }?.opener?.name?.id ?: entry.key))
                    }
                    .map { it.key }
                for (id in staleIds) {
                    val surface = surfaces[id] ?: continue
                    disposeSurface(id, surface)
                    surfaces.remove(id)
                }
                call.resolve()
            } catch (error: RuntimeException) {
                call.reject("reconcileOwner could not release stale Browser surfaces", error)
            }
        }
    }

    private fun surfaceState(id: String, surface: Surface): JSObject = JSObject().apply {
        put("id", id)
        put("exists", true)
        put("foregrounded", surface.foregrounded)
        put("paused", surface.paused)
        put("currentUrl", surfaceAddress(surface, surface.insecureOnly?.address ?: surface.movedTooOften ?: surface.securityBlocked ?: surface.failedUrl ?: surface.webView.url) ?: JSObject.NULL)
        put("process", surface.policy.process)
        put("storage", surface.policy.storage)
        put("owner", surface.owner)
        put("session", surface.session)
        put("epoch", surface.epoch)
        put("title", surface.webView.title?.takeUnless { surface.policy.manualSignIn }?.let(BrowserPageHandoffs::text) ?: JSObject.NULL)
        put("canGoBack", surface.webView.canGoBack())
        put("canGoForward", surface.webView.canGoForward())
        put("progress", surface.webView.progress)
        put("pageError", pageFailure(surface)?.let { if (surface.policy.manualSignIn) "The sign-in page failed to load" else it } ?: JSObject.NULL)
        put("securityBlocked", blockedAddress(surface) != null)
        put("insecureOnly", surface.insecureOnly != null)
        put("textZoom", surface.webView.settings.textZoom)
        put("muted", surface.muted)
        put("pageScale", surface.pageScale)
    }

    private fun HostOuterClip.hasValidGeometry(): Boolean =
        x.isFinite() && y.isFinite() && width.isFinite() && height.isFinite() &&
            topLeftRadius.isFinite() && topRightRadius.isFinite() &&
            bottomRightRadius.isFinite() && bottomLeftRadius.isFinite() &&
            width >= 0.0 && height >= 0.0 && topLeftRadius >= 0.0 &&
            topRightRadius >= 0.0 && bottomRightRadius >= 0.0 && bottomLeftRadius >= 0.0

    /** The below-host input router, made on first use. */
    private fun ensureInputRouter(): BelowHostInputRouter = inputRouter ?: BelowHostInputRouter(activity, { page ->
        if (page == null) bridge.webView else surfaces.values.firstOrNull { it.container === page }?.webView
    }) {
        surfaces.values.filter { takesPageInput(it.policy.layer, it.foregrounded, it.paused, it.disposed) }.map { it.container }
    }.also { inputRouter = it }

    /** Keeps the below-host input router directly above the host WebView's branch. */
    private fun placeInputRouter(host: ViewGroup, branch: View) = placeRouter(host, branch, ensureInputRouter())

    /** Removes the input router once no below-host surface is left. */
    private fun releaseUnusedRouter() {
        if (surfaces.values.any { it.policy.layer == SurfaceLayer.BELOW_HOST && !it.disposed }) return
        inputRouter?.let { (it.parent as? ViewGroup)?.removeView(it) }
        inputRouter = null
    }

    private fun applyGeometry(surface: Surface, density: Float) {
        surface.container.setOuterClip(
            surface.outerClip?.let { clip ->
                RoundedOuterClip(
                    left = ((clip.x - surface.x) * density).toFloat(),
                    top = ((clip.y - surface.y) * density).toFloat(),
                    right = ((clip.x - surface.x + clip.width) * density).toFloat(),
                    bottom = ((clip.y - surface.y + clip.height) * density).toFloat(),
                    topLeftRadius = (clip.topLeftRadius * density).toFloat(),
                    topRightRadius = (clip.topRightRadius * density).toFloat(),
                    bottomRightRadius = (clip.bottomRightRadius * density).toFloat(),
                    bottomLeftRadius = (clip.bottomLeftRadius * density).toFloat(),
                )
            },
        )
        applyOcclusions(surface, density)
    }

    private fun applyOcclusions(surface: Surface, density: Float) {
        surface.container.setOcclusions(
            surface.occlusions.map { rect ->
                RoundedOcclusionRect(
                    left = ((rect.x - surface.x) * density).toFloat(),
                    top = ((rect.y - surface.y) * density).toFloat(),
                    right = ((rect.x - surface.x + rect.width) * density).toFloat(),
                    bottom = ((rect.y - surface.y + rect.height) * density).toFloat(),
                    cornerRadius = (rect.cornerRadius * density).toFloat(),
                )
            },
        )
    }
}

internal data class RoundedOuterClip(
    val left: Float,
    val top: Float,
    val right: Float,
    val bottom: Float,
    val topLeftRadius: Float,
    val topRightRadius: Float,
    val bottomRightRadius: Float,
    val bottomLeftRadius: Float,
) {
    private val normalizedRadii: FloatArray = run {
        val raw = floatArrayOf(
            topLeftRadius.coerceAtLeast(0f),
            topRightRadius.coerceAtLeast(0f),
            bottomRightRadius.coerceAtLeast(0f),
            bottomLeftRadius.coerceAtLeast(0f),
        )
        val width = (right - left).coerceAtLeast(0f)
        val height = (bottom - top).coerceAtLeast(0f)
        fun edgeScale(length: Float, first: Float, second: Float): Float {
            val total = first + second
            return if (total > 0f) length / total else 1f
        }
        val scale = minOf(
            1f,
            edgeScale(width, raw[0], raw[1]),
            edgeScale(width, raw[3], raw[2]),
            edgeScale(height, raw[0], raw[3]),
            edgeScale(height, raw[1], raw[2]),
        )
        FloatArray(raw.size) { index -> raw[index] * scale }
    }

    fun pathRadii(): FloatArray = floatArrayOf(
        normalizedRadii[0],
        normalizedRadii[0],
        normalizedRadii[1],
        normalizedRadii[1],
        normalizedRadii[2],
        normalizedRadii[2],
        normalizedRadii[3],
        normalizedRadii[3],
    )

    fun contains(x: Float, y: Float): Boolean {
        if (x < left || x > right || y < top || y > bottom) return false
        val topLeft = normalizedRadii[0]
        val topRight = normalizedRadii[1]
        val bottomRight = normalizedRadii[2]
        val bottomLeft = normalizedRadii[3]
        val (radius, centerX, centerY) = when {
            x < left + topLeft && y < top + topLeft ->
                Triple(topLeft, left + topLeft, top + topLeft)
            x > right - topRight && y < top + topRight ->
                Triple(topRight, right - topRight, top + topRight)
            x > right - bottomRight && y > bottom - bottomRight ->
                Triple(bottomRight, right - bottomRight, bottom - bottomRight)
            x < left + bottomLeft && y > bottom - bottomLeft ->
                Triple(bottomLeft, left + bottomLeft, bottom - bottomLeft)
            else -> return true
        }
        if (radius <= 0f) return true
        val dx = x - centerX
        val dy = y - centerY
        return dx * dx + dy * dy <= radius * radius
    }
}

internal data class RoundedOcclusionRect(
    val left: Float,
    val top: Float,
    val right: Float,
    val bottom: Float,
    val cornerRadius: Float,
) {
    fun contains(x: Float, y: Float): Boolean {
        if (x < left || x > right || y < top || y > bottom) return false
        val radius =
            cornerRadius
                .coerceAtMost((right - left) / 2f)
                .coerceAtMost((bottom - top) / 2f)
        if (
            radius <= 0f ||
            x in (left + radius)..(right - radius) ||
            y in (top + radius)..(bottom - radius)
        ) {
            return true
        }
        val centerX = if (x < left + radius) left + radius else right - radius
        val centerY = if (y < top + radius) top + radius else bottom - radius
        val dx = x - centerX
        val dy = y - centerY
        return dx * dx + dy * dy <= radius * radius
    }
}

/**
 * Clips the native page to its rounded React host, then removes host-rendered
 * chrome while keeping the page full-size and live. Returning false outside
 * that outer clip or inside an occlusion lets the parent continue hit-testing
 * the Capacitor host WebView underneath.
 *
 * In the `below-host` layer the host draws over the page, so the page is clipped
 * only to its outer clip's rectangle: no rounded clip and no holes, which a
 * WebView's draw functor would apply aliased. Occlusions are then host-owned
 * rects for input and capture masking only.
 */
internal class OccludingSurfaceLayout(
    context: Context,
    val layer: SurfaceLayer = SurfaceLayer.ABOVE_HOST,
) : FrameLayout(context) {
    private var outerClip: RoundedOuterClip? = null
    private var occlusions: List<RoundedOcclusionRect> = emptyList()
    private val clipPath = Path()

    fun setOuterClip(clip: RoundedOuterClip?) {
        if (outerClip == clip) return
        outerClip = clip
        invalidate()
    }

    fun setOcclusions(rects: List<RoundedOcclusionRect>) {
        if (occlusions == rects) return
        occlusions = rects
        // A below-host page draws the same whatever its occlusions, so only input and capture
        // read them and nothing needs redrawing.
        if (layer != SurfaceLayer.BELOW_HOST) invalidate()
    }

    /**
     * Set once the host has sent its rects with setOcclusionRects. Until then a below-host
     * page takes no input, so chrome the host draws first cannot pass a tap to the website.
     */
    var hostRectsReceived = false

    /** Whether a point in this layout's pixels is the website's, not host chrome's. */
    fun pageOwns(x: Float, y: Float): Boolean =
        hostRectsReceived && pageOwnsPoint(x, y, width, height, outerClip, occlusions)

    fun ownsVisibleBounds(bounds: Rect): Boolean =
        layer == SurfaceLayer.BELOW_HOST && !bounds.isEmpty &&
            pageOwns(bounds.left.toFloat(), bounds.top.toFloat()) &&
            pageOwns(bounds.right - 0.5f, bounds.top.toFloat()) &&
            pageOwns(bounds.left.toFloat(), bounds.bottom - 0.5f) &&
            pageOwns(bounds.right - 0.5f, bounds.bottom - 0.5f) &&
            occlusions.none { clip ->
                bounds.left < clip.right && bounds.right > clip.left && bounds.top < clip.bottom && bounds.bottom > clip.top
            }

    override fun dispatchDraw(canvas: Canvas) {
        if (layer == SurfaceLayer.BELOW_HOST) {
            val clip = outerClip ?: return super.dispatchDraw(canvas)
            val saveCount = canvas.save()
            canvas.clipRect(clip.left, clip.top, clip.right, clip.bottom)
            super.dispatchDraw(canvas)
            canvas.restoreToCount(saveCount)
            return
        }
        if (outerClip == null && occlusions.isEmpty()) {
            super.dispatchDraw(canvas)
            return
        }
        val saveCount = canvas.save()
        outerClip?.let { clip ->
            clipPath.reset()
            clipPath.addRoundRect(
                RectF(clip.left, clip.top, clip.right, clip.bottom),
                clip.pathRadii(),
                Path.Direction.CW,
            )
            canvas.clipPath(clipPath)
        }
        for (rect in occlusions) {
            clipPath.reset()
            clipPath.addRoundRect(
                RectF(rect.left, rect.top, rect.right, rect.bottom),
                rect.cornerRadius,
                rect.cornerRadius,
                Path.Direction.CW,
            )
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                canvas.clipOutPath(clipPath)
            } else {
                @Suppress("DEPRECATION")
                canvas.clipPath(clipPath, Region.Op.DIFFERENCE)
            }
        }
        super.dispatchDraw(canvas)
        canvas.restoreToCount(saveCount)
    }

    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        if (
            event.actionMasked == MotionEvent.ACTION_DOWN &&
            (outerClip?.contains(event.x, event.y) == false ||
                occlusions.any { it.contains(event.x, event.y) })
        ) {
            return false
        }
        return super.dispatchTouchEvent(event)
    }
}

internal fun findNearestFrameLayoutAncestor(view: View): FrameLayout? {
    var current = view.parent
    while (current is View) {
        if (current is FrameLayout) return current
        current = current.parent
    }
    return null
}
