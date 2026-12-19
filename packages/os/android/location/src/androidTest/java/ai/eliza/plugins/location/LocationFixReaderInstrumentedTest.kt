/**
 * Exercises production framework location requests on an Android emulator.
 * A real LocationManager test provider supplies fixes; no Google services,
 * external GPS injection, skipped assertions or mocked readers are involved.
 */
package ai.eliza.plugins.location

import android.Manifest
import android.content.Context
import android.content.ContextWrapper
import android.location.Criteria
import android.location.Location
import android.location.LocationManager
import android.os.Build
import android.os.Bundle
import android.os.Looper
import android.os.SystemClock
import androidx.test.core.app.ActivityScenario
import androidx.lifecycle.Lifecycle
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import com.getcapacitor.BridgeActivity
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

class LocationBridgeTestActivity : BridgeActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        registerPlugin(LocationPlugin::class.java)
        super.onCreate(savedInstanceState)
    }
}

@RunWith(AndroidJUnit4::class)
class LocationFixReaderInstrumentedTest {
    @get:Rule
    val permissionRule = GrantPermissionRule.grant(
        Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION,
    )
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context: Context get() = instrumentation.targetContext
    private val manager get() = context.getSystemService(LocationManager::class.java)
    private val reader get() = LocationFixReader(context)
    private val handles = mutableListOf<LocationFixReader.RequestHandle>()
    private var providerAdded = false
    private var scenario: ActivityScenario<LocationReaderShowcaseActivity>? = null

    @Before
    fun createProvider() {
        check(Build.HARDWARE.contains("cutf") || Build.HARDWARE.contains("ranchu") || Build.HARDWARE.contains("goldfish")) {
            "Framework location fixture requires a disposable emulator"
        }
        // Foreground location permission requires a resumed host on stock Android.
        scenario = ActivityScenario.launch(LocationReaderShowcaseActivity::class.java).also {
            assertEquals(Lifecycle.State.RESUMED, it.state)
        }
        shell("appops set ${context.packageName} android:mock_location allow")
        check(manager.isProviderEnabled(LocationManager.GPS_PROVIDER)) { "Enable emulator location before this test" }
        @Suppress("DEPRECATION")
        manager.addTestProvider(LocationManager.GPS_PROVIDER, false, true, false, false, true, true, true,
            Criteria.POWER_LOW, Criteria.ACCURACY_FINE)
        providerAdded = true
        manager.setTestProviderEnabled(LocationManager.GPS_PROVIDER, true)
    }

    @After
    fun cleanup() {
        instrumentation.runOnMainSync { handles.forEach { it.cancel() } }
        if (providerAdded) manager.removeTestProvider(LocationManager.GPS_PROVIDER)
        shell("appops set ${context.packageName} android:mock_location default")
        scenario?.close()
        scenario = null
    }

    @Test
    fun currentFixAndCacheReadBackExactFrameworkCoordinates() {
        val registered = CountDownLatch(1)
        val delivered = CountDownLatch(1)
        val result = AtomicReference<Location>()
        instrumentation.runOnMainSync {
            handles += reader.getCurrentPosition("high", 3000, 0, { fix, cached ->
                assertFalse(cached)
                result.set(fix)
                delivered.countDown()
            }, { code, message -> fail("$code: $message") }, registered::countDown)
        }
        assertTrue(registered.await(2, TimeUnit.SECONDS))
        inject(37.4219999)
        assertTrue("Framework fix must be delivered", delivered.await(4, TimeUnit.SECONDS))
        assertEquals(37.4219999, result.get().latitude, 0.000001)
        assertEquals(-122.0840575, result.get().longitude, 0.000001)
        val cachedResult = CountDownLatch(1)
        instrumentation.runOnMainSync {
            handles += reader.getCurrentPosition("high", 3000, 60000, { fix, cached ->
                assertTrue(cached)
                assertEquals(result.get().latitude, fix.latitude, 0.000001)
                cachedResult.countDown()
            }, { code, message -> fail("$code: $message") })
        }
        assertTrue("Cached read must settle", cachedResult.await(1, TimeUnit.SECONDS))
    }

    @Test
    fun navigationAndTimeoutContinueDuringProviderLookup() {
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val settled = CountDownLatch(1)
        val outcome = AtomicReference<String>()
        val lookupThread = AtomicReference<Thread>()
        val delayed = object : ContextWrapper(context) {
            override fun getSystemService(name: String): Any? {
                if (name == Context.LOCATION_SERVICE) {
                    lookupThread.set(Thread.currentThread())
                    entered.countDown()
                    if (Looper.myLooper() != Looper.getMainLooper()) {
                        check(release.await(5, TimeUnit.SECONDS))
                    }
                }
                return super.getSystemService(name)
            }
        }
        try {
            instrumentation.runOnMainSync {
                handles += LocationFixReader(delayed).getCurrentPosition("high", 500, 0, { _, _ ->
                    outcome.set("fix")
                    settled.countDown()
                }, { code, _ ->
                    outcome.set(code)
                    settled.countDown()
                })
            }
            assertTrue(entered.await(2, TimeUnit.SECONDS))
            assertNotSame("Location lookup ran on the UI thread", Looper.getMainLooper().thread, lookupThread.get())
            requireNotNull(scenario).moveToState(Lifecycle.State.STARTED)
            assertEquals(Lifecycle.State.STARTED, scenario?.state)
            assertTrue(settled.await(2, TimeUnit.SECONDS))
            assertEquals("TIMEOUT", outcome.get())
        } finally {
            release.countDown()
        }
        requireNotNull(scenario).moveToState(Lifecycle.State.RESUMED)
        inject(39.0)
        instrumentation.waitForIdleSync()
        assertEquals("TIMEOUT", outcome.get())
    }

    @Test
    fun timeoutSettlesOnceAndRemovesTheListener() {
        val settled = CountDownLatch(1)
        val callbacks = AtomicInteger()
        instrumentation.runOnMainSync {
            handles += reader.getCurrentPosition("high", 100, 0, { _, _ ->
                callbacks.incrementAndGet()
                fail("No fix was injected before timeout")
            }, { code, _ ->
                assertEquals("TIMEOUT", code)
                callbacks.incrementAndGet()
                settled.countDown()
            })
        }
        assertTrue(settled.await(2, TimeUnit.SECONDS))
        inject(38.0)
        instrumentation.waitForIdleSync()
        SystemClock.sleep(200)
        assertEquals(1, callbacks.get())
    }

    @Test
    fun watchDeliversUpdatesAndCancellationStopsDelivery() {
        val registered = CountDownLatch(1)
        val delivered = CountDownLatch(1)
        val callbacks = AtomicInteger()
        lateinit var watch: LocationFixReader.RequestHandle
        instrumentation.runOnMainSync {
            watch = reader.watchPosition("high", 0, 0f, 0, registered::countDown, { _, cached ->
                assertFalse(cached)
                callbacks.incrementAndGet()
                delivered.countDown()
            }, { code, message -> fail("$code: $message") })
            handles += watch
        }
        assertTrue(registered.await(2, TimeUnit.SECONDS))
        inject(36.0)
        assertTrue(delivered.await(3, TimeUnit.SECONDS))
        instrumentation.runOnMainSync { watch.cancel(); watch.cancel() }
        val count = callbacks.get()
        inject(35.0)
        SystemClock.sleep(200)
        instrumentation.waitForIdleSync()
        assertEquals(count, callbacks.get())
    }

    @Test
    fun capacitorRegistersAWatchAndClearsItWhileAnotherFixIsPending() {
        ActivityScenario.launch(LocationBridgeTestActivity::class.java).use { screen ->
            fun evaluate(script: String): String {
                val response = AtomicReference<String>()
                val done = CountDownLatch(1)
                screen.onActivity { activity ->
                    activity.bridge.webView.evaluateJavascript(script) {
                        response.set(it)
                        done.countDown()
                    }
                }
                assertTrue(done.await(5, TimeUnit.SECONDS))
                return response.get()
            }
            fun awaitResult(expression: String): String {
                val deadline = SystemClock.elapsedRealtime() + 15_000
                while (SystemClock.elapsedRealtime() < deadline) {
                    val result = evaluate(expression)
                    if (result != "null") return result
                }
                throw AssertionError("The WebView did not answer: $expression")
            }
            assertEquals("true", awaitResult("window.Capacitor?.nativePromise ? true : null"))
            evaluate("""
                const bridge = window.Capacitor
                const call = (method, data = {}) => bridge.nativePromise("ElizaLocation", method, data)
                const fail = error => { window.problem = String(error) }
                const fixes = []
                const watch = bridge.addListener("ElizaLocation", "locationChange", value => fixes.push(value))
                call("checkPermissions").then(async permission => {
                    const first = await call("watchPosition", {accuracy: "high", maxAge: 0})
                    window.watching = { ...permission, ...first }
                }).catch(fail)
            """.trimIndent())
            val watch = JSONObject(awaitResult("window.problem || window.watching"))
            assertEquals("granted", watch.getString("location"))
            assertEquals("precise", watch.getString("accuracy"))
            assertTrue(watch.getString("watchId").isNotBlank())
            inject(36.25)
            val live = JSONObject(awaitResult("window.problem || fixes[0]"))
            assertFalse(live.getBoolean("cached"))
            assertEquals(36.25, live.getJSONObject("coords").getDouble("latitude"), 0.000001)
            evaluate("""
                const pending = call("getCurrentPosition", {accuracy: "high", maxAge: 0, timeout: 1000})
                    .then(() => "unexpected fix", error => error.code)
                call("clearWatch", {watchId: window.watching.watchId}).then(async () => {
                    const cached = await call("getCurrentPosition", {accuracy: "high", maxAge: 60000, timeout: 3000})
                    window.result = { cached, outcome: await pending }
                }).catch(fail)
            """.trimIndent())
            val result = JSONObject(awaitResult("window.problem || window.result"))
            val cached = result.getJSONObject("cached")
            assertTrue(cached.getBoolean("cached"))
            assertEquals(36.25, cached.getJSONObject("coords").getDouble("latitude"), 0.000001)
            assertEquals("TIMEOUT", result.getString("outcome"))
            inject(37.0)
            instrumentation.waitForIdleSync()
            assertEquals("1", evaluate("fixes.length"))
        }
    }

    @Test
    fun invalidDurationsRejectBeforeRegistering() {
        instrumentation.runOnMainSync {
            assertThrows(IllegalArgumentException::class.java) {
                reader.getCurrentPosition("high", 0, 0, { _, _ -> fail() }, { _, _ -> fail() })
            }
            assertThrows(IllegalArgumentException::class.java) {
                reader.watchPosition("high", -1, 0f, { fail() }, { fail() })
            }
        }
    }

    private fun inject(latitude: Double) {
        manager.setTestProviderLocation(LocationManager.GPS_PROVIDER, Location(LocationManager.GPS_PROVIDER).apply {
            this.latitude = latitude
            longitude = -122.0840575
            accuracy = 1f
            time = System.currentTimeMillis()
            elapsedRealtimeNanos = SystemClock.elapsedRealtimeNanos()
        })
    }

    private fun shell(command: String) {
        instrumentation.uiAutomation.executeShellCommand(command).use { descriptor ->
            java.io.FileInputStream(descriptor.fileDescriptor).use { it.readBytes() }
        }
    }
}
