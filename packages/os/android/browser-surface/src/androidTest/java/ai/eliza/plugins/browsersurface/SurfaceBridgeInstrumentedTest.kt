/**
 * Drives the plugin through a real Capacitor bridge, as the host page would, and loads
 * pages from a local server: the state each `navigationChanged` carries, the check that
 * lets a surface id be created again, where the below-host input router goes, what a
 * paused page does with its dialogs and with taps, and how a tapped new window is requested.
 */
// spec/os/browser/surface/commands.md, "Story: Drive a page only as the app asks"; spec/os/browser/surface/pageRequests.md, "Story: Leave the page for another app or a full browser only when I choose"; spec/os/browser/surface/lifecycle.md, "Story: Hear once when a page closed by itself, and what it shows"; spec/os/index.md, "Protected sign-in opens in a new temporary browser profile"; spec/os/browser/surface/lifecycle.md, "Story: Let the page take input only where and when I can see it"
package ai.eliza.plugins.browsersurface

import android.accessibilityservice.AccessibilityService
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.getcapacitor.BridgeActivity
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.MessageHandler
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginResult
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class SurfaceBridgeInstrumentedTest {
    class Host : BridgeActivity() {
        override fun onCreate(savedInstanceState: Bundle?) {
            registerPlugin(ElizaSurfaceManagerPlugin::class.java)
            super.onCreate(savedInstanceState)
        }
    }

    /** Records what the plugin sends back to the host page, by callback id. */
    private class Replies(host: Host) : MessageHandler(host.bridge, host.bridge.webView, null) {
        val results = LinkedBlockingQueue<Pair<String, JSONObject>>()

        override fun sendResponseMessage(call: PluginCall, successResult: PluginResult?, errorResult: PluginResult?) {
            val reply = errorResult?.let { JSONObject().put("error", it.toString()) }
                ?: JSONObject(successResult?.toString() ?: "{}")
            results.put(call.callbackId to reply)
        }
    }

    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val identity = JSObject().put("owner", "bridge-test").put("session", "s1").put("epoch", 1)
    private lateinit var server: ServerSocket
    private lateinit var scenario: ActivityScenario<Host>
    private lateinit var activity: Host
    private lateinit var plugin: ElizaSurfaceManagerPlugin
    private lateinit var replies: Replies
    private var nextCallback = 0
    private val origin get() = "http://127.0.0.1:${server.localPort}"

    @Before
    fun start() {
        server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        Thread {
            while (!server.isClosed) {
                val socket = try { server.accept() } catch (_: Exception) { break }
                socket.use {
                    val path = it.getInputStream().bufferedReader().readLine()?.split(" ")?.getOrNull(1) ?: "/"
                    val body = (when (path) {
                        "/opener" -> OPENER
                        "/film" -> FILM
                        else -> "<!doctype html><title>Page ${path.trim('/')}</title><p>$path</p>"
                    }).toByteArray()
                    it.getOutputStream().write(
                        ("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: ${body.size}\r\n" +
                            "Connection: close\r\n\r\n").toByteArray() + body,
                    )
                }
            }
        }.apply { isDaemon = true }.start()
        scenario = ActivityScenario.launch(Host::class.java)
        scenario.onActivity { host ->
            activity = host
            plugin = host.bridge.getPlugin("ElizaSurfaceManager").instance as ElizaSurfaceManagerPlugin
            replies = Replies(host)
        }
        call("reconcileOwner") { put("desiredIds", JSArray()) }
    }

    @After
    fun stop() {
        runCatching { call("destroySurface") { put("id", SURFACE) } }
        scenario.close()
        server.close()
    }

    /** Calls a plugin method as the host page would, and returns the callback id. */
    private fun send(method: String, keepAlive: Boolean = false, data: JSObject.() -> Unit): String {
        val id = "cb-${nextCallback++}"
        val options = JSObject(identity.toString()).apply(data)
        val call = PluginCall(replies, "ElizaSurfaceManager", id, method, options)
        call.setKeepAlive(keepAlive)
        ElizaSurfaceManagerPlugin::class.java.getMethod(method, PluginCall::class.java).invoke(plugin, call)
        return id
    }

    /** Waits for the next reply to [id]: its data, or `{error}` when it was rejected. */
    private fun answer(id: String): JSONObject {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20)
        while (System.nanoTime() < deadline) {
            val (callback, result) = replies.results.poll(200, TimeUnit.MILLISECONDS) ?: continue
            if (callback == id) return result
            replies.results.put(callback to result)
        }
        throw AssertionError("no reply to $id")
    }

    /** Waits for the reply to [id], failing on a rejection. */
    private fun reply(id: String): JSONObject = answer(id).also {
        if (it.has("error")) throw AssertionError("$id rejected: ${it.get("error")}")
    }

    private fun call(method: String, data: JSObject.() -> Unit): JSONObject = reply(send(method, data = data))

    private fun listen(event: String): String = send("addListener", keepAlive = true) { put("eventName", event) }

    /** The next navigationChanged event whose page is [path] and has finished loading. */
    private fun navigationChanged(listener: String, path: String): JSONObject {
        while (true) {
            val event = reply(listener)
            if (event.optString("currentUrl").endsWith(path) && event.optInt("progress") == 100) return event
        }
    }

    private fun newWindow(listener: String, waitMs: Long = 20_000): String? {
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(waitMs)
        val others = mutableListOf<Pair<String, JSONObject>>()
        try {
            while (System.nanoTime() < deadline) {
                val next = replies.results.poll(200, TimeUnit.MILLISECONDS) ?: continue
                if (next.first != listener) others += next
                else if (next.second.optBoolean("newWindow")) return next.second.getString("url")
            }
            return null
        } finally {
            replies.results.addAll(others)
        }
    }

    private fun create(layer: String, intercept: Boolean = false, answers: Boolean = false, path: String = "/page", url: String = "$origin$path",
        textZoom: Int? = null) = call("createSurface") {
        put("id", SURFACE)
        put("url", url)
        textZoom?.let { put("textZoom", it) }
        put("process", "shared")
        put("storage", "shared")
        put("layer", layer)
        put("interceptNavigation", intercept)
        put("answersRequests", answers)
    }

    private fun onMain(block: () -> Unit) = instrumentation.runOnMainSync(block)

    private fun place() {
        val outerClip = JSObject().put("x", 0).put("y", 0).put("width", 200).put("height", 200)
            .put("cornerRadii", JSObject().put("topLeft", 0).put("topRight", 0).put("bottomRight", 0).put("bottomLeft", 0))
        call("setBounds") {
            put("id", SURFACE)
            put("x", 0)
            put("y", 0)
            put("width", 200)
            put("height", 200)
            put("outerClip", outerClip)
        }
    }

    private fun site(): WebView {
        lateinit var site: WebView
        onMain { site = (children(hostAndBranch().first).single { it is OccludingSurfaceLayout } as ViewGroup).getChildAt(0) as WebView }
        return site
    }

    private fun tap(site: WebView, fraction: Float) {
        var x = 0f
        var y = 0f
        onMain {
            val at = IntArray(2).also(site::getLocationOnScreen)
            x = at[0] + site.width / 2f
            y = at[1] + site.height * fraction
        }
        val now = SystemClock.uptimeMillis()
        for (action in listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
            val event = MotionEvent.obtain(now, SystemClock.uptimeMillis(), action, x, y, 0)
            instrumentation.sendPointerSync(event)
            event.recycle()
        }
    }

    /** The FrameLayout the plugin adds surfaces to, and the bridge WebView's branch in it. */
    private fun hostAndBranch(): Pair<ViewGroup, View> {
        val host = findNearestFrameLayoutAncestor(activity.bridge.webView)!!
        return host to hostBranch(host, activity.bridge.webView)!!
    }

    private fun children(host: ViewGroup) = (0 until host.childCount).map(host::getChildAt)

    private fun js(view: WebView, script: String): String {
        val latch = CountDownLatch(1)
        var result = ""
        onMain { view.evaluateJavascript(script) { result = it; latch.countDown() } }
        assertTrue("no result for $script", latch.await(10, TimeUnit.SECONDS))
        return result
    }

    /** Sends a press at [x],[y] (host pixels) to the router and lifts it; true when the page took it. */
    private fun pressThroughRouter(router: View, x: Float, y: Float): Boolean {
        var taken = false
        onMain {
            val now = SystemClock.uptimeMillis()
            val down = MotionEvent.obtain(now, now, MotionEvent.ACTION_DOWN, x, y, 0)
            taken = router.dispatchTouchEvent(down)
            down.recycle()
            val cancel = MotionEvent.obtain(now, now, MotionEvent.ACTION_CANCEL, x, y, 0)
            router.dispatchTouchEvent(cancel)
            cancel.recycle()
        }
        return taken
    }

    @Test
    fun navigationChangedCarriesTheStateThatGetSurfaceStateReturns() {
        val listener = listen("navigationChanged")
        call("createSurface") {
            put("id", SURFACE)
            put("url", "$origin/first")
            put("process", "shared")
            put("storage", "shared")
        }
        val first = navigationChanged(listener, "/first")
        assertEquals(SURFACE, first.getString("id"))
        assertEquals("bridge-test", first.getString("owner"))
        assertEquals("Page first", first.getString("title"))
        assertEquals(false, first.getBoolean("canGoBack"))

        call("navigate") {
            put("id", SURFACE)
            put("url", "$origin/second")
        }
        val second = navigationChanged(listener, "/second")
        assertEquals("$origin/second", second.getString("currentUrl"))
        assertEquals("Page second", second.getString("title"))
        assertEquals(true, second.getBoolean("canGoBack"))
        assertEquals(false, second.getBoolean("canGoForward"))

        // The page is still, so the state read now is the state the event carried.
        val state = call("getSurfaceState") { put("id", SURFACE) }
        for (key in state.keys()) {
            assertNotNull("event is missing $key", second.opt(key))
            assertEquals(key, state.get(key).toString(), second.get(key).toString())
        }
    }

    @Test
    fun manualSignInKeepsTheBrowserToolsOutsideTheTemporaryProfile() {
        val invalid = answer(send("createSurface") {
            put("id", SURFACE)
            put("purpose", "manual-sign-in")
            put("process", "shared")
            put("storage", "shared")
        })
        assertTrue(invalid.optString("error").contains("INVALID_REQUEST"))

        val created = answer(send("createSurface") {
            put("id", SURFACE)
            put("purpose", "manual-sign-in")
            put("process", "isolated")
            put("storage", "isolated")
        })
        val attestationAvailable = BrowserLoginFields.supported()
        android.util.Log.i("SurfaceBridgeTests", "originAttestationAvailable=$attestationAvailable")
        if (!attestationAvailable) {
            assertTrue(created.optString("error").contains("UNSUPPORTED"))
            assertFalse(call("getSurfaceState") { put("id", SURFACE) }.getBoolean("exists"))
            return
        }
        assertFalse(created.toString(), created.has("error"))
        call("presentSurface") { put("id", SURFACE) }
        for (method in listOf("readPage", "controlPage", "observeHistory")) {
            val denied = answer(send(method) {
                put("id", SURFACE)
                if (method == "controlPage") put("command", JSObject().put("subaction", "snapshot"))
            })
            assertTrue("$method: $denied", denied.optString("error").contains("PROTECTED_SURFACE"))
        }

        val changedPurpose = answer(send("createSurface") {
            put("id", SURFACE)
            put("process", "isolated")
            put("storage", "isolated")
        })
        assertTrue(changedPurpose.optString("error").contains("already exists"))
    }

    @Test
    fun aSurfaceIdIsCreatedAgainOnlyInTheSameLayer() {
        create("below-host")
        // The same options again keep the one surface.
        create("below-host")
        val other = answer(
            send("createSurface") {
                put("id", SURFACE)
                put("process", "shared")
                put("storage", "shared")
                put("layer", "above-host")
            },
        )
        assertTrue(other.optString("error").contains("already exists"))
        var surfaces = 0
        onMain { surfaces = children(hostAndBranch().first).count { it is OccludingSurfaceLayout } }
        assertEquals(1, surfaces)
    }

    @Test
    fun theRouterSitsJustAboveTheBridgeWebViewUntilTheLastBelowHostSurfaceCloses() {
        create("below-host")
        onMain {
            val (host, branch) = hostAndBranch()
            val views = children(host)
            val page = views.single { it is OccludingSurfaceLayout }
            val router = views.single { it is BelowHostInputRouter }
            assertTrue(views.indexOf(page) < views.indexOf(branch))
            assertEquals(views.indexOf(branch) + 1, views.indexOf(router))
        }
        call("destroySurface") { put("id", SURFACE) }
        onMain { assertFalse(children(hostAndBranch().first).any { it is BelowHostInputRouter }) }
    }

    @Test
    fun aPausedPageCancelsItsDialogAndTakesNoTaps() {
        val loaded = listen("navigationChanged")
        val dialogs = listen("dialogRequested")
        create("below-host", answers = true)
        place()
        call("setOcclusionRects") {
            put("id", SURFACE)
            put("rects", JSArray())
        }
        call("presentSurface") { put("id", SURFACE) }
        navigationChanged(loaded, "/page")

        lateinit var router: View
        lateinit var site: WebView
        var x = 0f
        var y = 0f
        onMain {
            val views = children(hostAndBranch().first)
            router = views.single { it is BelowHostInputRouter }
            site = (views.single { it is OccludingSurfaceLayout } as ViewGroup).getChildAt(0) as WebView
            // The page's CSS (100, 100), wherever the host placed it, in the router's coordinates.
            val page = IntArray(2).also(site::getLocationOnScreen)
            val routerAt = IntArray(2).also(router::getLocationOnScreen)
            val cssPixel = activity.resources.displayMetrics.density
            x = page[0] + 100 * cssPixel - routerAt[0]
            y = page[1] + 100 * cssPixel - routerAt[1]
        }
        instrumentation.waitForIdleSync()
        assertTrue("a shown page takes a press", pressThroughRouter(router, x, y))

        js(site, "window.answer='waiting';setTimeout(()=>{window.answer=String(confirm('Go on?'))})")
        assertEquals(SURFACE, reply(dialogs).getString("id"))
        call("pauseSurface") { put("id", SURFACE) }
        // Nobody can answer a paused page's dialog, so it is cancelled, never accepted.
        val end = SystemClock.uptimeMillis() + 10_000
        while (js(site, "window.answer") == "\"waiting\"") {
            check(SystemClock.uptimeMillis() < end) { "the dialog was not dismissed" }
            SystemClock.sleep(100)
        }
        assertEquals("\"false\"", js(site, "window.answer"))
        assertFalse("a paused page takes no press", pressThroughRouter(router, x, y))

        call("resumeSurface") { put("id", SURFACE) }
        assertTrue("a resumed page takes presses again", pressThroughRouter(router, x, y))
    }

    @Test
    fun aTappedNewWindowIsRequestedOnceWhetherItsFirstLoadIsOverriddenOrIntercepted() {
        val requested = listen("navigationRequested")
        val loaded = listen("navigationChanged")
        create("above-host", intercept = true, path = "/opener")
        place()
        call("presentSurface") { put("id", SURFACE) }
        navigationChanged(loaded, "/opener")
        val site = site()
        instrumentation.waitForIdleSync()
        for ((fraction, popup) in listOf(0.25f to "/link-popup", 0.75f to "/script-popup")) {
            tap(site, fraction)
            assertEquals("$origin$popup", newWindow(requested))
            assertNull("the window is requested once", newWindow(requested, 4_000))
        }
    }

    private fun refused(method: String, data: JSObject.() -> Unit): String =
        answer(send(method, data = data)).optString("error").also { assertTrue("$method was accepted", it.isNotEmpty()) }

    private fun quiet(listener: String, waitMs: Long = 2_000): Boolean {
        SystemClock.sleep(waitMs)
        val waiting = generateSequence { replies.results.poll() }.toList()
        replies.results.addAll(waiting)
        return waiting.none { it.first == listener }
    }

    // spec/os/browser/surface/commands.md, "A page keeps the text size it was created with or last given, its sound changes only as the app asks, and leaving full screen is reported once"
    @Test
    fun aPageStartsAtTheAppsTextSizeAndOnlyItsOwnRealmChangesIt() {
        val loaded = listen("navigationChanged")
        create("above-host", textZoom = 150)
        place()
        call("presentSurface") { put("id", SURFACE) }
        assertEquals(150, navigationChanged(loaded, "/page").getInt("textZoom"))
        val site = site()
        val height = "document.querySelector('p').offsetHeight"
        val large = js(site, height).toInt()
        call("setTextZoom") { put("id", SURFACE).put("percent", 100) }
        val end = SystemClock.uptimeMillis() + 10_000
        while (js(site, height).toInt() >= large) {
            check(SystemClock.uptimeMillis() < end) { "the text did not shrink from $large" }
            SystemClock.sleep(100)
        }
        for (method in listOf("setTextZoom", "setMuted", "exitFullscreen", "openPageInBrowser")) {
            refused(method) { put("id", SURFACE).put("percent", 200).put("muted", true).put("session", "s0") }
            refused(method) { put("id", "no-such-surface").put("percent", 200).put("muted", true) }
        }
        refused("setTextZoom") { put("id", SURFACE).put("percent", 301) }
        val state = call("getSurfaceState") { put("id", SURFACE) }
        assertEquals(100, state.getInt("textZoom"))
        assertFalse(state.getBoolean("muted"))
        if (call("getEngineState") {}.getBoolean("mute")) {
            call("setMuted") { put("id", SURFACE).put("muted", true) }
            assertTrue(call("getSurfaceState") { put("id", SURFACE) }.getBoolean("muted"))
        }
    }

    // spec/os/browser/surface/commands.md, "A page keeps the text size it was created with or last given, its sound changes only as the app asks, and leaving full screen is reported once"
    @Test
    fun theAppEndsAPagesFullScreenOnceAndThePageIsTold() {
        val loaded = listen("navigationChanged")
        val changed = listen("fullscreenChanged")
        create("above-host", path = "/film")
        place()
        call("presentSurface") { put("id", SURFACE) }
        navigationChanged(loaded, "/film")
        val site = site()
        instrumentation.waitForIdleSync()
        tap(site, 0.5f)
        assertTrue(reply(changed).getBoolean("active"))
        call("exitFullscreen") { put("id", SURFACE) }
        assertFalse(reply(changed).getBoolean("active"))
        val end = SystemClock.uptimeMillis() + 10_000
        while (js(site, "String(document.fullscreenElement)") != "\"null\"") {
            check(SystemClock.uptimeMillis() < end) { "the page still fills the screen" }
            SystemClock.sleep(100)
        }
        call("exitFullscreen") { put("id", SURFACE) }
        assertTrue("a page that does not fill the screen reports nothing", quiet(changed))
    }

    // spec/os/browser/surface/pageRequests.md, "Another app opens only for the held link I tapped, and for a refused sign-in page the website that asked opens in a full browser only when I choose"
    @Test
    fun aSignInAddressLoadsNothingAndIsRequestedWhereverASurfaceIsGivenIt() {
        val asked = listen("identityProviderRequested")
        val loaded = listen("navigationChanged")
        val address = "https://accounts.google.com/o/oauth2/v2/auth?client_id=test"
        create("above-host", url = address)
        val first = reply(asked)
        assertEquals(address, first.getString("url"))
        assertEquals(address, first.getString("openUrl"))
        assertFalse(first.getBoolean("userGesture"))
        assertTrue(call("getSurfaceState") { put("id", SURFACE) }.isNull("currentUrl"))
        if (!first.getBoolean("browserAvailable")) {
            assertTrue(refused("openIdentityProvider") { put("id", SURFACE).put("requestId", first.getString("requestId")) }
                .contains("IDENTITY_BROWSER_UNAVAILABLE"))
            assertTrue(refused("openPageInBrowser") { put("id", SURFACE) }.contains("BROWSER_UNAVAILABLE"))
        }
        create("above-host")
        navigationChanged(loaded, "/page")
        create("above-host", url = address)
        assertEquals(address, reply(asked).getString("url"))
        assertEquals("$origin/page", call("getSurfaceState") { put("id", SURFACE) }.getString("currentUrl"))
        call("destroySurface") { put("id", SURFACE) }
    }

    // spec/os/browser/surface/pageRequests.md, "The page I see or the one that failed opens in one named other browser only when I choose, and its closing is reported"
    @Test
    fun aFailedPageOpensInTheOtherBrowserAndItsClosingIsReportedOnce() {
        val loaded = listen("navigationChanged")
        val closed = listen("browserClosed")
        create("above-host")
        navigationChanged(loaded, "/page")
        assertTrue(refused("openPageInBrowser") { put("id", SURFACE) }.contains("PAGE_NOT_OPENABLE"))
        call("navigate") { put("id", SURFACE).put("url", "https://127.0.0.2/shop") }
        val failed = generateSequence { reply(loaded) }.first { !it.isNull("pageError") }
        assertEquals("https://127.0.0.2/shop", failed.getString("currentUrl"))
        val opened = answer(send("openPageInBrowser") { put("id", SURFACE) })
        if (opened.optString("error").contains("BROWSER_UNAVAILABLE")) return
        assertEquals(opened.toString(), "dispatched", opened.optString("status"))
        fun front() = ParcelFileDescriptor.AutoCloseInputStream(
            instrumentation.uiAutomation.executeShellCommand("dumpsys activity activities")).bufferedReader().readText()
            .lines().firstOrNull { "topResumedActivity" in it }.orEmpty()
        val end = SystemClock.uptimeMillis() + 60_000
        while (activity.packageName in front()) {
            check(SystemClock.uptimeMillis() < end) { "no other browser came to the front" }
            SystemClock.sleep(500)
        }
        val left = mutableSetOf<String>()
        while (true) {
            val screen = front()
            if (activity.packageName in screen) break
            check(SystemClock.uptimeMillis() < end) { "the other browser did not close: $screen" }
            SystemClock.sleep(1_000)
            if (screen.isNotEmpty() && front() == screen && left.add(screen)) {
                instrumentation.uiAutomation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK)
            }
        }
        assertEquals(SURFACE, reply(closed).getString("id"))
        assertTrue("one closing is reported once", quiet(closed))
    }

    // spec/os/browser/surface/lifecycle.md, "A page flagged unsafe is a security block with no way past it, and a site without a secure version stops as insecure-only"
    @Test
    fun aSiteWithoutASecureVersionStopsAtItsHttpAddress() {
        val loaded = listen("navigationChanged")
        fun stopped(): JSONObject {
            while (true) {
                val event = reply(loaded)
                if (event.optBoolean("insecureOnly")) return event
            }
        }
        create("above-host", url = "http://127.0.0.2/shop")
        val refusedSecurely = stopped()
        assertEquals("http://127.0.0.2/shop", refusedSecurely.getString("currentUrl"))
        assertEquals(BrowserSurfaceRequests.INSECURE_ONLY, refusedSecurely.getString("pageError"))
        assertFalse(refusedSecurely.getBoolean("securityBlocked"))
        call("navigate") { put("id", SURFACE).put("url", "$origin/page") }
        assertFalse(navigationChanged(loaded, "/page").getBoolean("insecureOnly"))
        call("navigate") { put("id", SURFACE).put("url", "http://127.0.0.2:${server.localPort}/shop") }
        assertEquals("http://127.0.0.2:${server.localPort}/shop", stopped().getString("currentUrl"))
    }

    private companion object {
        const val SURFACE = "bridge-surface"
        const val FILM = "<!doctype html><meta name=viewport content=\"width=device-width\"><title>Page film</title>" +
            "<button onclick=\"document.documentElement.requestFullscreen()\" style=\"position:fixed;inset:0;width:100%;height:100%\">film</button>"
        const val OPENER = "<!doctype html><meta name=viewport content=\"width=device-width\"><title>Page opener</title>" +
            "<a href=\"/link-popup\" target=\"_blank\" style=\"position:fixed;left:0;top:0;width:100%;height:50%\">link</a>" +
            "<button onclick=\"window.open('/script-popup')\" style=\"position:fixed;left:0;top:50%;width:100%;height:50%\">script</button>"
    }
}
