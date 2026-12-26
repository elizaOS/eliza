/**
 * Drives the plugin through a real Capacitor bridge, as the host page would, and loads
 * pages from a local server: the state each `navigationChanged` carries, the check that
 * lets a surface id be created again, where the below-host input router goes, what a
 * paused page does with its dialogs and with taps, and how a tapped new window is requested.
 */
// spec/os/browser/surface/commands.md, "Story: Drive a page only as the app asks"; spec/os/browser/surface/pageRequests.md, "Story: Leave the page for another app or a full browser only when I choose"; spec/os/browser/surface/lifecycle.md, "Story: Hear once when a page closed by itself, and what it shows"; spec/os/index.md, "Protected sign-in opens in a new temporary browser profile"; spec/os/browser/surface/lifecycle.md, "Story: Let the page take input only where and when I can see it"
package ai.eliza.plugins.browsersurface

import android.accessibilityservice.AccessibilityService
import android.app.Activity
import android.app.Instrumentation
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.util.SparseArray
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.autofill.AutofillValue
import android.webkit.SafeBrowsingResponse
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.browser.customtabs.CustomTabsService
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.webkit.WebViewFeature
import com.getcapacitor.BridgeActivity
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.MessageHandler
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginResult
import java.lang.ref.WeakReference
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.CopyOnWriteArrayList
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
import org.junit.Assume.assumeTrue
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

    class Sheet : Activity() {
        override fun onCreate(savedInstanceState: Bundle?) {
            super.onCreate(savedInstanceState)
            opened += this
        }

        companion object {
            val opened = CopyOnWriteArrayList<Sheet>()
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
        Sheet.opened.clear()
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
                    val status = if (path == "/sign-in") "302 Found\r\nLocation: ${SecureSites.SIGN_IN}" else "200 OK"
                    it.getOutputStream().write(
                        ("HTTP/1.1 $status\r\nContent-Type: text/html\r\nContent-Length: ${body.size}\r\n" +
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
        put("url", url)
        textZoom?.let { put("textZoom", it) }
        policy(layer, intercept, answers)
    }

    private fun JSObject.policy(layer: String, intercept: Boolean = false, answers: Boolean = false) {
        put("id", SURFACE)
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

    // spec/os/browser/surface/lifecycle.md, "A saved login is offered only on the shown, running page the engine committed over https"; spec/os/browser/surface/commands.md, "Reading needs the shown, loaded page, and a paused page is never driven or observed"
    @Test
    fun aSavedLoginIsFilledOnlyOnThePageISeeAndNeverReadBackOrSubmitted() = SecureSites(instrumentation.context).use {
        val loaded = listen("navigationChanged")
        fun JSObject.saved(offered: Boolean) = policy("above-host").also { put("url", "https://login.site.test/login").put("loginFields", offered) }
        assertEquals(false, call("createSurface") { policy("above-host") }.getBoolean("loginFields"))
        assertTrue(refused("createSurface") { saved(true) }.contains("already exists"))
        call("destroySurface") { put("id", SURFACE) }

        val attests = BrowserLoginFields.supported()
        assertEquals(attests, call("createSurface") { saved(true) }.getBoolean("loginFields"))
        assertEquals("the same options keep the surface", attests, call("createSurface") { saved(true) }.getBoolean("loginFields"))
        assertTrue(refused("createSurface") { saved(false) }.contains("already exists"))
        place()
        navigationChanged(loaded, "/login")
        val frame = children(hostAndBranch().first).single { it is OccludingSurfaceLayout } as ViewGroup
        val site = frame.getChildAt(0) as WebView
        onMain { assertEquals(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS, site.importantForAutofill) }
        assertEquals(if (attests) 2 else 1, frame.childCount)
        if (!attests) return@use

        val anchor = frame.getChildAt(1) as BrowserLoginFields.Anchor
        fun offered(): Boolean {
            var offered = false
            onMain { offered = anchor.importantForAutofill == View.IMPORTANT_FOR_AUTOFILL_YES }
            return offered
        }
        fun fill(password: String) = onMain {
            anchor.autofill(SparseArray<AutofillValue>().apply {
                for (binding in 4..400 step 4) {
                    put(binding + 1, AutofillValue.forText("person"))
                    put(binding + 2, AutofillValue.forText(password))
                }
            })
        }
        fun field(name: String) = js(site, "document.forms[0].elements['$name'].value").trim('"')
        fun focus() {
            call("presentSurface") { put("id", SURFACE) }
            js(site, "document.activeElement.blur()")
            tap(site, 0.45f)
            awaitTrue("the focused login was not offered", ::offered)
        }
        fun read(): String {
            val text = call("readPage") { put("id", SURFACE) }.toString()
            return text + call("controlPage") { put("id", SURFACE).put("command", JSObject().put("subaction", "snapshot")) }
        }
        assertFalse("a hidden page is offered no login", offered())
        focus()
        assertFalse(read().contains("[hidden]"))
        fill(SAVED)
        awaitTrue("the login was not filled") { field("password") == SAVED }
        assertEquals("person", field("username"))
        js(site, "document.forms[0].elements['code'].value='$CODE';copy()")
        val after = read()
        assertFalse("a filled password was read back", after.contains(SAVED))
        assertFalse("a typed code was read back", after.contains(CODE))
        assertTrue(after.contains("[hidden]"))
        assertEquals("a fill submits nothing", "0", js(site, "window.submitted"))

        for ((leave, back) in listOf("pauseSurface" to "resumeSurface", "presentSurface" to "presentSurface")) {
            focus()
            call(leave) { if (leave == "pauseSurface") put("id", SURFACE) }
            assertFalse("$leave left the login offered", offered())
            fill("late-$SAVED")
            assertEquals(SAVED, field("password"))
            call(back) { put("id", SURFACE) }
        }
        focus()
        js(site, "history.pushState(0,'','/login?step=2')")
        awaitTrue("a move within the page left the login offered") { !offered() }
        openPage("https://login.site.test/page")
        navigationChanged(loaded, "/page")
        assertFalse("another page was offered the login", offered())
        openPage("https://login.site.test/moving-login")
        navigationChanged(loaded, "/moved-login")
        focus()
        fill(SAVED)
        awaitTrue("a page that moved while it loaded was not filled") { field("password") == SAVED }
    }

    private fun awaitTrue(message: String, holds: () -> Boolean) {
        val end = SystemClock.uptimeMillis() + 10_000
        while (!holds()) {
            assertTrue(message, SystemClock.uptimeMillis() < end)
            SystemClock.sleep(100)
        }
    }

    private fun opener(url: String = "https://opener.site.test/windows", intercept: Boolean = false, more: JSObject.() -> Unit = {}): String {
        val loaded = listen("navigationChanged")
        call("createSurface") {
            policy("above-host", intercept, answers = true)
            put("url", url).put("childWindows", true)
            more()
        }
        place()
        call("presentSurface") { put("id", SURFACE) }
        navigationChanged(loaded, Uri.parse(url).path!!)
        instrumentation.waitForIdleSync()
        return loaded
    }

    private fun pages(): List<WebView> {
        lateinit var pages: List<WebView>
        onMain { pages = children(hostAndBranch().first).filterIsInstance<OccludingSurfaceLayout>().map { it.getChildAt(0) as WebView } }
        return pages
    }

    private fun claim(window: JSONObject, id: String = CHILD, url: String? = null) = call("createSurface") {
        put("id", id).put("windowId", window.getString("windowId"))
        url?.let { put("url", it) }
    }

    private fun unavailable(window: JSONObject) =
        assertTrue(refused("createSurface") { put("id", "late-window").put("windowId", window.getString("windowId")) }.contains("WINDOW_UNAVAILABLE"))

    // spec/os/browser/surface/pageRequests.md, "A window waits for its host only after my tap on the shown, running page, is claimed at most once, and ends with its opener's page"; spec/os/browser/surface/lifecycle.md, "A page's window becomes a surface with its opener's whole policy, and only such a surface closes when its page closes itself"
    @Test
    fun aTappedWindowIsClaimedOnceReportsBackToItsOpenerAndClosesItself() = SecureSites(instrumentation.context).use { sites ->
        val asked = listen("windowRequested")
        val dialogs = listen("dialogRequested")
        val closed = listen("surfaceClosed")
        val loaded = opener()
        val first = pages().single()
        js(first, "window.typed='kept';window.open('https://login.site.test/window');window.close()")
        assertTrue("a window without a tap is refused", quiet(asked))
        assertEquals("no other surface closes itself", 1, pages().size)

        tap(first, 0.125f)
        val window = reply(asked)
        assertEquals(SURFACE, window.getString("id"))
        assertEquals("https://login.site.test/window", window.getString("url"))
        assertTrue("a window is reported once", quiet(asked))
        val waiting = window.getString("windowId")
        assertFalse(call("getSurfaceState") { put("id", waiting) }.getBoolean("exists"))
        assertTrue(refused("presentSurface") { put("id", waiting) }.isNotEmpty())
        assertTrue(refused("createSurface") { put("id", CHILD).put("windowId", waiting).put("answersRequests", false) }.contains("INVALID_REQUEST"))
        assertTrue(refused("createSurface") { put("id", SURFACE).put("windowId", waiting) }.contains("already exists"))
        assertEquals(false, claim(window).getBoolean("loginFields"))
        unavailable(window)

        val child = pages().single { it !== first }
        assertEquals("https://login.site.test/window", arrived(loaded) { it.getString("id") == CHILD && it.optInt("progress") == 100 }.getString("currentUrl"))
        assertEquals("the page's first script was answered by the surface's own rules", "\"false null\"", js(child, "window.early"))
        assertTrue("a waiting window asks nothing", quiet(dialogs))
        call("presentSurface") { put("id", CHILD) }
        val page = answer(send("controlPage") { put("id", CHILD).put("command", JSObject().put("subaction", "snapshot")) }).toString()
        assertTrue(page, page.contains(if (SurfaceControlChannel.supported()) "Finish" else "UNSUPPORTED"))
        assertEquals("true", js(child, "opener!==null"))
        assertEquals("the opener's page stayed", "\"kept\"", js(first, "window.typed"))
        js(child, "setTimeout(finish)")
        val gone = reply(closed)
        assertEquals(CHILD, gone.getString("id"))
        assertEquals("page-closed", gone.getString("reason"))
        assertTrue("a window closes once", quiet(closed))
        assertEquals("\"signed in\"", js(first, "document.title"))
        assertEquals(1, sites.requests.count { it == "login.site.test/window" })
    }

    // spec/os/browser/surface/pageRequests.md, "A window waits for its host only after my tap on the shown, running page, is claimed at most once, and ends with its opener's page"
    @Test
    fun aWindowWithoutAnOpenerOrAnAddressStillWaitsAndEndsWithItsOpenersPage() = SecureSites(instrumentation.context).use {
        val asked = listen("windowRequested")
        val closed = listen("surfaceClosed")
        val loaded = opener()
        val first = pages().single()
        tap(first, 0.375f)
        val apart = reply(asked)
        claim(apart)
        val child = pages().single { it !== first }
        arrived(loaded) { it.getString("id") == CHILD && it.optInt("progress") == 100 }
        assertEquals("true", js(child, "opener===null"))
        call("destroySurface") { put("id", CHILD) }

        tap(first, 0.625f)
        val blank = reply(asked)
        assertTrue(blank.isNull("url"))
        claim(blank)
        js(first, "blank.location='https://login.site.test/window'")
        assertEquals("https://login.site.test/window", arrived(loaded) { it.getString("id") == CHILD && it.optInt("progress") == 100 }.getString("currentUrl"))
        call("destroySurface") { put("id", CHILD) }

        tap(first, 0.125f)
        val reconciled = reply(asked)
        call("reconcileOwner") { put("desiredIds", JSArray().put(SURFACE)) }
        claim(reconciled)
        val alone = pages().single { it !== first }
        call("reconcileOwner") { put("desiredIds", JSArray().put(SURFACE)) }
        assertEquals("a claimed window is kept only by its own name", 1, pages().size)
        assertFalse(alone.isAttachedToWindow)
        call("presentSurface") { put("id", SURFACE) }

        tap(first, 0.125f)
        val unclaimed = reply(asked)
        SystemClock.sleep(11_000)
        unavailable(unclaimed)
        assertEquals(1, pages().size)
        repeat(BrowserPageHandoffs.MAX_PENDING_DIALOGS) {
            tap(first, 0.125f)
            reply(asked)
            SystemClock.sleep(ViewConfiguration.getDoubleTapTimeout().toLong())
        }
        tap(first, 0.125f)
        assertTrue("only so many windows wait", quiet(asked))
        openPage("https://opener.site.test/page")
        arrived(loaded) { it.optString("currentUrl").endsWith("/page") && it.optInt("progress") == 100 }
        assertEquals("the opener's windows left with its page", 1, pages().size)
        assertTrue(quiet(closed))
    }

    // spec/os/browser/surface/pageRequests.md, "A window waits for its host only after my tap on the shown, running page, is claimed at most once, and ends with its opener's page"; spec/os/browser/surface/pageRequests.md, "A window's page that needs another app or a refused sign-in is handed back to its opener"
    @Test
    fun aGuardedSurfacesWindowReachesAnotherSiteOnlyWhenApprovedAndHandsARefusedSignInBack() = SecureSites(instrumentation.context).use { sites ->
        val asked = listen("windowRequested")
        val requested = listen("navigationRequested")
        val signIn = listen("identityProviderRequested")
        val closed = listen("surfaceClosed")
        val loaded = opener(intercept = true)
        val first = pages().single()
        tap(first, 0.125f)
        claim(reply(asked))
        val request = reply(requested)
        assertEquals(CHILD, request.getString("id"))
        assertEquals("https://login.site.test/window", request.getString("url"))
        assertFalse("nothing is sent before the host approves", "login.site.test/window" in sites.requests)
        call("navigate") { put("id", CHILD).put("url", request.getString("url")) }
        val child = pages().single { it !== first }
        awaitTrue("the approved page did not load") { js(child, "typeof finish") == "\"function\"" }
        assertEquals("true", js(child, "opener!==null"))
        js(child, "location.href='https://store.site.test/page'")
        assertEquals("https://store.site.test/page", reply(requested).getString("url"))
        js(child, "setTimeout(()=>{location.href='${SecureSites.SIGN_IN}'})")
        val refused = reply(signIn)
        assertEquals(SURFACE, refused.getString("id"))
        assertEquals("https://opener.site.test/windows", refused.getString("openUrl"))
        val gone = reply(closed)
        assertEquals(CHILD, gone.getString("id"))
        assertEquals("handed-back", gone.getString("reason"))

        tap(first, 0.125f)
        claim(reply(asked), url = "https://login.site.test/window")
        assertEquals("https://login.site.test/window", arrived(loaded) { it.getString("id") == CHILD && it.optInt("progress") == 100 }.getString("currentUrl"))
        assertTrue("an approved address is not asked for again", quiet(requested))
        tap(first, 0.875f)
        assertEquals(SURFACE, reply(signIn).getString("id"))
        assertTrue("a window that never loaded is not offered", quiet(asked))
        assertTrue(quiet(closed))
        assertFalse(sites.requests.any { it.startsWith("accounts.") || it.contains(" accounts.") })
    }

    // spec/os/browser/surface/pageRequests.md, "A file a waiting window gets is asked for on its opener, or on the window once it is claimed"
    @Test
    fun aFileOpenedInANewWindowIsAskedForOnceAndLeavesNoEmptyWindow() = SecureSites(instrumentation.context).use { sites ->
        val asked = listen("windowRequested")
        val files = listen("downloadRequested")
        val closed = listen("surfaceClosed")
        for (guarded in listOf(false, true)) {
            opener("https://opener.site.test/files", guarded)
            val first = pages().single()
            tap(first, 0.165f)
            val file = reply(files)
            assertEquals(SURFACE, file.getString("id"))
            assertEquals("https://opener.site.test/statement", file.getString("url"))
            assertEquals("statement.pdf", file.getString("fileName"))
            assertTrue("a file is asked for once", quiet(files))
            unavailable(reply(asked))
            assertEquals("the empty window left", 1, pages().size)
            assertEquals("https://opener.site.test/files", call("getSurfaceState") { put("id", SURFACE) }.getString("currentUrl"))

            tap(first, 0.5f)
            val ready = reply(asked)
            assertEquals("https://opener.site.test/ready", ready.getString("url"))
            assertTrue("a waiting window's file waits with it", quiet(files))
            claim(ready)
            assertEquals(CHILD, reply(files).getString("id"))
            call("destroySurface") { put("id", CHILD) }
            call("destroySurface") { put("id", SURFACE) }
        }
        assertTrue(quiet(closed))
        assertEquals(4, sites.requests.count { it == "opener.site.test/statement" })
    }

    // spec/os/browser/surface/pageRequests.md, "A window waits for its host only after my tap on the shown, running page, is claimed at most once, and ends with its opener's page"; spec/os/browser/surface/pageRequests.md, "A window's page that needs another app or a refused sign-in is handed back to its opener"
    @Test
    fun aClaimNeverRequestsAWindowsPageAgainAndAWindowOutlivesItsOpener() = SecureSites(instrumentation.context).use { sites ->
        val asked = listen("windowRequested")
        val signIn = listen("identityProviderRequested")
        val closed = listen("surfaceClosed")
        for (guarded in listOf(false, true)) for ((address, shown) in listOf(
            "https://opener.site.test/start" to "https://opener.site.test/window", "http://opener.site.test/page" to "https://opener.site.test/page",
        )) {
            sites.requests.clear()
            opener("https://opener.site.test/files", guarded)
            val first = pages().single()
            js(first, "window.next='$address'")
            tap(first, 0.83f)
            val window = reply(asked)
            assertEquals(address, window.getString("url"))
            val child = pages().single { it !== first }
            awaitTrue("the window did not load $shown") { js(child, "document.readyState+location.href") == "\"complete$shown\"" }
            claim(window, url = address)
            assertTrue(quiet(asked))
            assertEquals("\"$shown\"", js(child, "location.href"))
            for (sent in listOf(address, shown)) assertEquals(sent, 1, sites.requests.count { it == sent.substringAfter("://") })

            call("destroySurface") { put("id", SURFACE) }
            js(child, "setTimeout(()=>{location.href='${SecureSites.SIGN_IN}'})")
            assertEquals("a window without its opener asks for itself", CHILD, reply(signIn).getString("id"))
            assertEquals(1, pages().size)
            call("destroySurface") { put("id", CHILD) }
        }
        assertTrue(quiet(closed))
    }

    // spec/os/browser/surface/lifecycle.md, "A page's window becomes a surface with its opener's whole policy, and only such a surface closes when its page closes itself"
    @Test
    fun aClosedOpenerIsLetGoWhileItsWindowStaysOpen() = SecureSites(instrumentation.context).use {
        val asked = listen("windowRequested")
        fun openAndTap(): WeakReference<WebView> {
            opener("https://opener.site.test/files")
            return WeakReference(pages().single().also { tap(it, 0.83f) })
        }
        val opener = openAndTap()
        claim(reply(asked))
        call("destroySurface") { put("id", SURFACE) }
        awaitTrue("the window keeps its closed opener in memory") {
            Runtime.getRuntime().gc()
            opener.get() == null
        }
        assertTrue(call("getSurfaceState") { put("id", CHILD) }.getBoolean("exists"))
    }

    // spec/os/browser/surface/profiles.md, "Story: Sign the device out of websites"; spec/os/browser/surface/lifecycle.md, "A surface is created with an explicit process and storage policy the device honours, and each id and generation names one surface"
    @Test
    fun purgingAProfileClosesTheWindowsItsPagesOpened() {
        assertTrue(refused("createSurface") {
            policy("above-host")
            put("storage", "isolated").put("childWindows", true)
        }.contains("INVALID_REQUEST"))
        assumeTrue(WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE))
        val asked = listen("windowRequested")
        val closed = listen("surfaceClosed")
        opener("$origin/opener") { put("storage", "isolated").put("profileKey", "windows") }
        val first = pages().single()
        tap(first, 0.75f)
        claim(reply(asked))
        tap(first, 0.75f)
        val waiting = reply(asked)
        assertEquals(3, pages().size)
        call("purgeProfiles") { put("profileKey", "windows") }
        val ends = listOf(reply(closed), reply(closed))
        assertEquals(setOf(SURFACE, CHILD), ends.map { it.getString("id") }.toSet())
        assertEquals(setOf("profile-purged"), ends.map { it.getString("reason") }.toSet())
        assertTrue(quiet(closed))
        assertEquals(0, pages().size)
        unavailable(waiting)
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
        create("above-host", textZoom = 120)
        assertEquals(120, call("getSurfaceState") { put("id", SURFACE) }.getInt("textZoom"))
        create("above-host")
        assertEquals(120, call("getSurfaceState") { put("id", SURFACE) }.getInt("textZoom"))
        call("setTextZoom") { put("id", SURFACE).put("percent", 100) }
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

    // spec/os/browser/surface/pageRequests.md, "The page I see or the one that failed opens in one named other browser only when I choose, and its closing is reported"; spec/os/browser/surface/pageRequests.md, "Each open says whether its closing will be reported, and only a browser that opens beside or over the app is waited for"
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
        val launched = CopyOnWriteArrayList<String>()
        val monitor = object : Instrumentation.ActivityMonitor() {
            override fun onStartActivity(intent: Intent): Instrumentation.ActivityResult? {
                if (intent.action == Intent.ACTION_VIEW) launched += intent.`package`.orEmpty()
                return null
            }
        }
        instrumentation.addMonitor(monitor)
        val opened = try { answer(send("openPageInBrowser") { put("id", SURFACE) }) } finally { instrumentation.removeMonitor(monitor) }
        if (opened.optString("error").contains("BROWSER_UNAVAILABLE")) return
        assertEquals(opened.toString(), "dispatched", opened.optString("status"))
        val reports = opensBesideTheApp(launched.single())
        assertEquals(reports, opened.getBoolean("reportsClosing"))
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
        if (reports) assertEquals(SURFACE, reply(closed).getString("id"))
        assertTrue("one closing is reported once, and never one Android cannot see", quiet(closed))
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

    private fun opensBesideTheApp(browser: String): Boolean = browser.isNotEmpty() && instrumentation.targetContext.packageManager
        .queryIntentServices(Intent(CustomTabsService.ACTION_CUSTOM_TABS_CONNECTION).setPackage(browser), 0).isNotEmpty()

    private val launchedBrowsers = CopyOnWriteArrayList<String>()

    private fun browserLaunches(run: (List<String>) -> Unit) {
        val opened = CopyOnWriteArrayList<String>()
        val monitor = object : Instrumentation.ActivityMonitor() {
            override fun onStartActivity(intent: Intent): Instrumentation.ActivityResult? {
                if (intent.action != Intent.ACTION_VIEW) return null
                opened += intent.dataString.orEmpty()
                launchedBrowsers += intent.`package`.orEmpty()
                intent.setPackage(null).setClassName(instrumentation.context, Sheet::class.java.name)
                return null
            }
        }
        instrumentation.addMonitor(monitor)
        try { run(opened) } finally { instrumentation.removeMonitor(monitor) }
    }

    private fun closeSheet(nth: Int = 0) {
        val end = SystemClock.uptimeMillis() + 20_000
        while (Sheet.opened.size <= nth) {
            check(SystemClock.uptimeMillis() < end) { "no other browser was opened" }
            SystemClock.sleep(100)
        }
        val sheet = Sheet.opened.removeAt(nth)
        onMain { sheet.finish() }
    }

    private fun state() = call("getSurfaceState") { put("id", SURFACE) }

    private fun arrived(listener: String, matches: (JSONObject) -> Boolean): JSONObject = generateSequence { reply(listener) }.first(matches)

    private fun openPage(url: String) = call("navigate") { put("id", SURFACE).put("url", url) }

    private fun openInBrowser(method: String, requestId: String? = null, id: String = SURFACE): Boolean {
        val opened = call(method) { put("id", id); requestId?.let { put("requestId", it) } }
        assertEquals("dispatched", opened.getString("status"))
        val reports = opensBesideTheApp(launchedBrowsers.last())
        assertEquals(reports, opened.getBoolean("reportsClosing"))
        return reports
    }

    // spec/os/browser/surface/pageRequests.md, "Another app opens only for the held link I tapped, and for a refused sign-in page the website that asked opens in a full browser only when I choose"
    @Test
    fun aWebsiteThatSendsMeToARefusedSignInPageIsWhatOpensInTheBrowser() = SecureSites(instrumentation.context).use { sites ->
        val asked = listen("identityProviderRequested")
        val loaded = listen("navigationChanged")
        val closed = listen("browserClosed")
        create("above-host", url = "http://shop.site.test/leave")
        val fresh = reply(asked)
        assertEquals(SecureSites.SIGN_IN, fresh.getString("url"))
        assertEquals("https://shop.site.test/leave", fresh.getString("openUrl"))
        assumeTrue("this device has another browser", fresh.getBoolean("browserAvailable"))
        browserLaunches { opened ->
            val reports = openInBrowser("openIdentityProvider", fresh.getString("requestId"))
            fun close() {
                closeSheet()
                if (reports) assertEquals(SURFACE, reply(closed).getString("id"))
                else assertTrue("a closing Android cannot see is not reported", quiet(closed))
            }
            close()
            openInBrowser("openPageInBrowser")
            close()
            place()
            call("presentSurface") { put("id", SURFACE) }
            openPage("https://shop.site.test/page")
            navigationChanged(loaded, "/page")
            openPage("http://store.site.test/leave")
            assertEquals("https://store.site.test/leave", reply(asked).getString("openUrl"))
            openInBrowser("openPageInBrowser")
            close()
            instrumentation.waitForIdleSync()
            tap(site(), 0.5f)
            val tapped = reply(asked)
            assertEquals("https://shop.site.test/page", tapped.getString("openUrl"))
            assertTrue(tapped.getBoolean("userGesture"))
            assertEquals(listOf("https://shop.site.test/leave", "https://shop.site.test/leave", "https://store.site.test/leave"), opened)
        }
        assertTrue(sites.requests.toString(), sites.requests.none { "google" in it })
    }

    // spec/os/browser/surface/pageRequests.md, "Another app opens only for the held link I tapped, and for a refused sign-in page the website that asked opens in a full browser only when I choose"
    @Test
    fun aLoadThatEndedWithoutAPageIsNotTheWebsiteThatAsked() = SecureSites(instrumentation.context).use { sites ->
        val asked = listen("identityProviderRequested")
        val loaded = listen("navigationChanged")
        val dialogs = listen("dialogRequested")
        create("above-host", answers = true, url = "https://shop.site.test/page")
        place()
        call("presentSurface") { put("id", SURFACE) }
        navigationChanged(loaded, "/page")
        val site = site()
        instrumentation.waitForIdleSync()
        tap(site, 0.5f)
        assertEquals("https://shop.site.test/page", reply(asked).getString("openUrl"))
        js(site, "onbeforeunload=event=>event.preventDefault()")
        openPage("https://store.site.test/page")
        val leaving = reply(dialogs)
        assertEquals("beforeunload", leaving.getString("kind"))
        call("answerDialog") { put("id", SURFACE).put("dialogId", leaving.getString("dialogId")).put("accept", false) }
        js(site, "onbeforeunload=null")
        tap(site, 0.5f)
        assertEquals("https://shop.site.test/page", reply(asked).getString("openUrl"))

        openPage("https://store.site.test/nothing")
        val end = SystemClock.uptimeMillis() + 20_000
        while ("store.site.test/nothing" !in sites.requests) {
            check(SystemClock.uptimeMillis() < end) { "the empty answer was never requested" }
            SystemClock.sleep(100)
        }
        SystemClock.sleep(1_000)
        tap(site, 0.5f)
        assertEquals("https://shop.site.test/page", reply(asked).getString("openUrl"))

        openPage("https://shop.site.test/page#part")
        while (js(site, "location.hash") != "\"#part\"") {
            check(SystemClock.uptimeMillis() < end + 20_000) { "the page did not move to its part" }
            SystemClock.sleep(100)
        }
        js(site, "history.pushState(null,'','/later')")
        tap(site, 0.5f)
        assertEquals("https://shop.site.test/later", reply(asked).getString("openUrl"))
    }

    // spec/os/browser/surface/pageRequests.md, "The page I see or the one that failed opens in one named other browser only when I choose, and its closing is reported"
    @Test
    fun aSignInPageNoWebsiteAskedForOpensNoOtherPage() = SecureSites(instrumentation.context).use {
        val asked = listen("identityProviderRequested")
        val loaded = listen("navigationChanged")
        create("above-host", path = "/sign-in")
        val waiting = reply(asked)
        assertTrue(waiting.isNull("openUrl"))
        val refusal = refused("openIdentityProvider") { put("id", SURFACE).put("requestId", waiting.getString("requestId")) }
        assertTrue(refusal, refusal.contains("PAGE_NOT_OPENABLE"))
        openPage("https://shop.site.test/page")
        navigationChanged(loaded, "/page")
        openPage("$origin/sign-in")
        val second = reply(asked)
        assertTrue(second.isNull("openUrl"))
        assertEquals(waiting.getBoolean("browserAvailable"), second.getBoolean("browserAvailable"))
        assertTrue(refused("openPageInBrowser") { put("id", SURFACE) }.contains("PAGE_NOT_OPENABLE"))
        assertTrue(refused("openIdentityProvider") { put("id", SURFACE).put("requestId", second.getString("requestId")) }.contains("PAGE_NOT_OPENABLE"))
        assertTrue(refused("openPageInBrowser") { put("id", SURFACE) }.contains("PAGE_NOT_OPENABLE"))
    }

    // spec/os/browser/surface/pageRequests.md, "The page I see or the one that failed opens in one named other browser only when I choose, and its closing is reported"; spec/os/browser/surface/pageRequests.md, "Each open says whether its closing will be reported, and only a browser that opens beside or over the app is waited for"
    @Test
    fun eachBrowserIsReportedClosedToTheSurfaceThatOpenedIt() = SecureSites(instrumentation.context).use {
        val loaded = listen("navigationChanged")
        val closed = listen("browserClosed")
        val asked = listen("identityProviderRequested")
        val other = "other-surface"
        try {
            create("above-host", url = SecureSites.SIGN_IN)
            assumeTrue("this device has another browser", reply(asked).getBoolean("browserAvailable"))
            for ((id, page) in listOf(SURFACE to "one", other to "two")) {
                call("createSurface") {
                    put("id", id).put("url", "https://shop.site.test/$page").put("process", "shared").put("storage", "shared")
                }
                arrived(loaded) { it.getString("id") == id && it.optString("currentUrl").endsWith("/$page") && it.optInt("progress") == 100 }
            }
            browserLaunches { opened ->
                val reports = openInBrowser("openPageInBrowser")
                assertEquals(reports, openInBrowser("openPageInBrowser", id = other))
                assertEquals(listOf("https://shop.site.test/one", "https://shop.site.test/two"), opened)
                closeSheet(1)
                quiet(closed)
                assertFalse("the first browser is still open", replies.results.any { it.first == closed && it.second.getString("id") == SURFACE })
                closeSheet()
                if (reports) assertEquals(setOf(SURFACE, other), setOf(reply(closed).getString("id"), reply(closed).getString("id")))
                assertTrue("each closing is reported once", quiet(closed))
            }
        } finally {
            call("destroySurface") { put("id", other) }
        }
    }

    // spec/os/browser/surface/lifecycle.md, "A page flagged unsafe is a security block with no way past it, and a site without a secure version stops as insecure-only"
    @Test
    fun aSiteWhoseSecureServerDropsTheConnectionStopsAsInsecureOnlyAndOneWithARefusedCertificateIsBlocked() = SecureSites(instrumentation.context).use {
        val loaded = listen("navigationChanged")
        create("above-host", url = "http://reset.test/shop")
        val sites = listOf("http://reset.test/shop", "http://closed.test", "http://shop.site.test/empty",
            "http://shop.site.test/insecure", "http://closed.my_shop.test/{id}?q=a|b")
        for ((index, address) in sites.withIndex()) {
            if (index > 0) openPage(address)
            val stopped = arrived(loaded) { it.optString("currentUrl") == address && it.optBoolean("insecureOnly") }
            assertEquals(BrowserSurfaceRequests.INSECURE_ONLY, stopped.getString("pageError"))
            assertFalse(stopped.getBoolean("securityBlocked"))
        }
        for (address in listOf("http://hosting.test/shop", "https://hosting.test/shop")) {
            openPage(address)
            val blocked = arrived(loaded) { it.optString("currentUrl") == "https://hosting.test/shop" }
            assertTrue(blocked.toString(), blocked.getBoolean("securityBlocked"))
            assertFalse(blocked.getBoolean("insecureOnly"))
            assertEquals(BrowserSurfaceRequests.CERTIFICATE_REFUSED, blocked.getString("pageError"))
            assertTrue(refused("openPageInBrowser") { put("id", SURFACE) }.contains("PAGE_NOT_OPENABLE"))
            openPage("$origin/page")
            navigationChanged(loaded, "/page")
        }
        openPage("http://my_shop.test/{id}?q=a|b")
        val stranger = arrived(loaded) { it.optString("currentUrl").startsWith("https://my_shop.test/") }
        assertTrue(stranger.toString(), stranger.getBoolean("securityBlocked"))
        assertFalse(stranger.getBoolean("insecureOnly"))
    }

    // spec/os/browser/surface/commands.md, "A page on an intercepting surface reaches another origin only through a load the app asked for, and a held navigation is reported and changes nothing"
    @Test
    fun aGuardedPageThatMovesOnManyTimesStillAsksBeforeAnotherSite() = SecureSites(instrumentation.context).use { sites ->
        val loaded = listen("navigationChanged")
        val requested = listen("navigationRequested")
        create("above-host", intercept = true, url = "http://shop.site.test/away/${SecureUpgrades.MOST}")
        val held = reply(requested)
        assertEquals("http://store.site.test/page", held.getString("url"))
        assertTrue(held.getBoolean("redirect"))
        assertFalse(state().getBoolean("insecureOnly"))
        assertEquals(SecureUpgrades.MOST, sites.requests.count { it.startsWith("shop.site.test/away/") })
        call("reloadSurface") { put("id", SURFACE) }
        quiet(loaded)
        assertTrue(sites.requests.toString(), sites.requests.none { it.startsWith("store.site.test") })
        openPage("http://store.site.test/page")
        assertEquals("https://store.site.test/page", navigationChanged(loaded, "/page").getString("currentUrl"))
    }

    // spec/os/browser/surface/commands.md, "A page on an intercepting surface reaches another origin only through a load the app asked for, and a held navigation is reported and changes nothing"
    @Test
    fun aGuardedPageOpenedAtOneOfItsPartsAsksBeforePostingToItsHttpAddress() = SecureSites(instrumentation.context).use { sites ->
        val loaded = listen("navigationChanged")
        val requested = listen("navigationRequested")
        create("above-host", intercept = true, url = "http://shop.site.test/page#part")
        assertEquals("https://shop.site.test/page#part", navigationChanged(loaded, "/page#part").getString("currentUrl"))
        js(site(), "(()=>{const f=document.createElement('form');f.method='post';f.action='http://shop.site.test/post';document.body.append(f);f.submit()})()")
        val held = reply(requested)
        assertEquals("http://shop.site.test/post", held.getString("url"))
        assertEquals("POST", held.getString("method"))
        assertTrue(sites.requests.toString(), sites.requests.none { it.endsWith("/post") })
    }

    // spec/os/browser/surface/lifecycle.md, "A page flagged unsafe is a security block with no way past it, and a site without a secure version stops as insecure-only"
    @Test
    fun aSiteThatMovesThePageOnTooManyTimesIsAFailedPageAndOneThatLoadsStartsTheCountAgain() = SecureSites(instrumentation.context).use { sites ->
        val loaded = listen("navigationChanged")
        create("above-host", url = "http://shop.site.test/hop/${SecureUpgrades.MOST}")
        val failed = arrived(loaded) { !it.isNull("pageError") }
        assertEquals(BrowserSurfaceRequests.MOVED_TOO_OFTEN, failed.getString("pageError"))
        assertEquals("https://shop.site.test/hop/0", failed.getString("currentUrl"))
        assertFalse(failed.getBoolean("insecureOnly"))
        assertFalse(failed.getBoolean("securityBlocked"))
        call("reloadSurface") { put("id", SURFACE) }
        arrived(loaded) { it.optString("currentUrl").endsWith("/hop/0") && it.optInt("progress") == 100 && it.isNull("pageError") }
        for (step in 1..SecureUpgrades.MOST + 1) {
            js(site(), "location.href='http://shop.site.test/step/$step'")
            assertTrue(navigationChanged(loaded, "/step/$step").isNull("pageError"))
        }
        assertEquals(SecureUpgrades.MOST + 1, sites.requests.count { it.startsWith("shop.site.test/step/") })
    }

    // spec/os/browser/surface/lifecycle.md, "A page flagged unsafe is a security block with no way past it, and a site without a secure version stops as insecure-only"
    @Test
    fun aFinishedPageThatSendsItselfBackToItsHttpAddressStopsAsInsecureOnly() = SecureSites(instrumentation.context).use { sites ->
        val loaded = listen("navigationChanged")
        create("above-host", url = "https://shop.site.test/again")
        val stopped = arrived(loaded) { it.optBoolean("insecureOnly") }
        assertEquals("http://shop.site.test/again", stopped.getString("currentUrl"))
        SystemClock.sleep(2_000)
        assertTrue(state().getBoolean("insecureOnly"))
        assertEquals(2, sites.requests.count { it == "shop.site.test/again" })
        replies.results.clear()
        call("reloadSurface") { put("id", SURFACE) }
        assertEquals("http://shop.site.test/again", arrived(loaded) { it.optBoolean("insecureOnly") }.getString("currentUrl"))
        assertEquals("a reload tries the secure version once more", 3, sites.requests.count { it == "shop.site.test/again" })
    }

    // spec/os/browser/surface/lifecycle.md, "A page flagged unsafe is a security block with no way past it, and a site without a secure version stops as insecure-only"
    @Test
    fun aLoadThatMovesOnTooOftenIsReportedOverAnEarlierBlockThatStillKeepsItsAddress() = SecureSites(instrumentation.context).use { sites ->
        val loaded = listen("navigationChanged")
        create("above-host", url = "https://hosting.test/shop")
        arrived(loaded) { it.optBoolean("securityBlocked") && it.optInt("progress") == 100 }
        openPage("http://shop.site.test/hop/${SecureUpgrades.MOST}")
        val failed = arrived(loaded) { it.optString("pageError") == BrowserSurfaceRequests.MOVED_TOO_OFTEN }
        assertEquals("https://shop.site.test/hop/0", failed.getString("currentUrl"))
        assertFalse(failed.getBoolean("securityBlocked"))
        openPage("https://store.site.test/nothing")
        val end = SystemClock.uptimeMillis() + 20_000
        while ("store.site.test/nothing" !in sites.requests) {
            check(SystemClock.uptimeMillis() < end) { "the empty answer was never requested" }
            SystemClock.sleep(100)
        }
        val now = state()
        assertEquals("https://hosting.test/shop", now.getString("currentUrl"))
        assertEquals(BrowserSurfaceRequests.CERTIFICATE_REFUSED, now.getString("pageError"))
        assertTrue(now.getBoolean("securityBlocked"))
        assertTrue(refused("openPageInBrowser") { put("id", SURFACE) }.contains("PAGE_NOT_OPENABLE"))
    }

    // spec/os/browser/surface/lifecycle.md, "A page's load state is reported as it was when sent, and a refused certificate is a security block that only a new address ends in this host model"
    @Test
    fun aBlockedPageStaysBlockedUntilItLoadsCleanlyOrAnotherPageStarts() = SecureSites(instrumentation.context).use { sites ->
        val loaded = listen("navigationChanged")
        val asked = listen("identityProviderRequested")
        val address = "https://mend.site.test/page"
        create("above-host", url = address)
        place()
        call("presentSurface") { put("id", SURFACE) }
        arrived(loaded) { it.optBoolean("securityBlocked") && it.optInt("progress") == 100 }
        fun stillBlocked() {
            assertTrue(refused("openPageInBrowser") { put("id", SURFACE) }.contains("PAGE_NOT_OPENABLE"))
            val now = state()
            assertTrue(now.toString(), now.getBoolean("securityBlocked"))
            assertEquals(address, now.getString("currentUrl"))
        }
        call("reloadSurface") { put("id", SURFACE) }
        stillBlocked()
        call("stopLoading") { put("id", SURFACE) }
        stillBlocked()
        openPage(SecureSites.SIGN_IN)
        val waiting = reply(asked)
        stillBlocked()
        assertTrue(refused("openIdentityProvider") { put("id", SURFACE).put("requestId", waiting.getString("requestId")) }.contains("PAGE_NOT_OPENABLE"))
        call("reloadSurface") { put("id", SURFACE) }
        SystemClock.sleep(3_000)
        stillBlocked()
        replies.results.clear()
        sites.mended = true
        call("reloadSurface") { put("id", SURFACE) }
        val clean = arrived(loaded) { !it.getBoolean("securityBlocked") }
        assertEquals(address, clean.getString("currentUrl"))
        assertTrue(clean.isNull("pageError"))
    }

    // spec/os/browser/surface/lifecycle.md, "A page flagged unsafe is a security block with no way past it, and a site without a secure version stops as insecure-only"
    @Test
    fun aFlaggedPageOrOneWithAFlaggedFrameIsBlockedAndOpensNowhere() {
        val loaded = listen("navigationChanged")
        create("above-host")
        place()
        call("presentSurface") { put("id", SURFACE) }
        navigationChanged(loaded, "/page")
        fun blockedAt(address: String) {
            val blocked = arrived(loaded) { it.getBoolean("securityBlocked") }
            assertEquals(address, blocked.getString("currentUrl"))
            assertEquals(BrowserSurfaceRequests.FLAGGED_UNSAFE, blocked.getString("pageError"))
            assertTrue(refused("openPageInBrowser") { put("id", SURFACE) }.contains("PAGE_NOT_OPENABLE"))
            assertTrue(state().getBoolean("securityBlocked"))
        }
        repeat(2) {
            openPage(FLAGGED)
            blockedAt(FLAGGED)
            quiet(loaded)
            assertEquals(FLAGGED, state().getString("currentUrl"))
            replies.results.clear()
        }
        openPage("$origin/next")
        assertFalse(arrived(loaded) { it.optString("currentUrl").endsWith("/next") }.getBoolean("securityBlocked"))
        quiet(loaded)
        replies.results.clear()

        val site = site()
        var reported: Boolean? = null
        val frame = object : WebResourceRequest {
            override fun getUrl() = Uri.parse("https://flagged.test/frame")
            override fun isForMainFrame() = false
            override fun isRedirect() = false
            override fun hasGesture() = false
            override fun getMethod() = "GET"
            override fun getRequestHeaders() = emptyMap<String, String>()
        }
        onMain {
            site.webViewClient.onSafeBrowsingHit(site, frame, WebViewClient.SAFE_BROWSING_THREAT_MALWARE, object : SafeBrowsingResponse() {
                override fun showInterstitial(allowReporting: Boolean) = throw AssertionError("the page offered a way past")
                override fun proceed(report: Boolean) = throw AssertionError("the frame was opened anyway")
                override fun backToSafety(report: Boolean) { reported = report }
            })
        }
        assertEquals(false, reported)
        blockedAt("$origin/next")
        call("reloadSurface") { put("id", SURFACE) }
        assertFalse(arrived(loaded) { !it.getBoolean("securityBlocked") }.getBoolean("securityBlocked"))
    }

    // spec/os/browser/surface/lifecycle.md, "A surface is created with an explicit process and storage policy the device honours, and each id and generation names one surface"
    @Test
    fun creatingASurfaceAgainKeepsThePageItAlreadyAskedFor() = SecureSites(instrumentation.context).use { sites ->
        val loaded = listen("navigationChanged")
        val asked = listen("identityProviderRequested")
        create("above-host", url = "http://shop.site.test/page")
        navigationChanged(loaded, "/page")
        val site = site()
        js(site, "window.typed='kept'")
        create("above-host", url = "http://shop.site.test/page")
        quiet(loaded)
        assertEquals("\"kept\"", js(site, "window.typed"))
        assertEquals(1, sites.requests.count { it == "shop.site.test/page" })
        create("above-host", url = SecureSites.SIGN_IN)
        val waiting = reply(asked).getString("requestId")
        create("above-host", url = SecureSites.SIGN_IN)
        assertTrue("one sign-in page is requested once", quiet(asked))
        browserLaunches {
            val held = answer(send("openIdentityProvider") { put("id", SURFACE).put("requestId", waiting) })
            assertFalse(held.toString(), held.optString("error").contains("IDENTITY_PROVIDER_NOT_PENDING"))
            if (held.optString("status") == "dispatched") closeSheet()
        }
        create("above-host", url = "https://store.site.test/page")
        assertEquals("https://store.site.test/page", arrived(loaded) { it.optString("currentUrl").contains("store") }.getString("currentUrl"))
    }

    private companion object {
        const val SURFACE = "bridge-surface"
        const val CHILD = "child-surface"
        const val SAVED = "saved-secret-9"
        const val CODE = "482913"
        const val FLAGGED = "chrome://safe-browsing/match?type=malware"
        const val FILM = "<!doctype html><meta name=viewport content=\"width=device-width\"><title>Page film</title>" +
            "<button onclick=\"document.documentElement.requestFullscreen()\" style=\"position:fixed;inset:0;width:100%;height:100%\">film</button>"
        const val OPENER = "<!doctype html><meta name=viewport content=\"width=device-width\"><title>Page opener</title>" +
            "<a href=\"/link-popup\" target=\"_blank\" style=\"position:fixed;left:0;top:0;width:100%;height:50%\">link</a>" +
            "<button onclick=\"window.open('/script-popup')\" style=\"position:fixed;left:0;top:50%;width:100%;height:50%\">script</button>"
    }
}
