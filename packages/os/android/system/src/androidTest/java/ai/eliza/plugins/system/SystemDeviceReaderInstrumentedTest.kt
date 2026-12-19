/**
 * Verifies system bridge reads against live Android role, audio and settings APIs.
 * Instrumentation uses real device state without replacing native services.
 */
package ai.eliza.plugins.system

import android.app.role.RoleManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioManager
import android.os.Build
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class SystemDeviceReaderInstrumentedTest {

    private val context: Context
        get() = InstrumentationRegistry.getInstrumentation().targetContext

    @Test
    fun readConnectivityAndLocationWhileThePowerReportWaits() {
        val reading = CountDownLatch(2)
        val release = CountDownLatch(1)
        val delayed = object : ContextWrapper(context) {
            override fun registerReceiver(receiver: BroadcastReceiver?, filter: IntentFilter): Intent? {
                if (filter.hasAction(Intent.ACTION_BATTERY_CHANGED)) {
                    reading.countDown()
                    check(release.await(8, TimeUnit.SECONDS))
                }
                return super.registerReceiver(receiver, filter)
            }
        }
        fun request(field: String?): CompletableFuture<Map<String, Any>?> {
            val reply = CompletableFuture<Map<String, Any>?>()
            SystemFacts.request(delayed, field) { reply.complete(it) }
            return reply
        }
        val report = request(null)
        val battery = request("battery")
        try {
            assertTrue(reading.await(3, TimeUnit.SECONDS))
            for (field in listOf("wifiActive", "locationEnabled")) {
                val facts = requireNotNull(request(field).get(2, TimeUnit.SECONDS))
                assertEquals(setOf(field), facts.keys)
                assertTrue(facts[field] is Boolean)
            }
            for (field in listOf("wifiEnabled", "bluetoothEnabled", "mobileDataEnabled", "interruptionFilter")) {
                val facts = requireNotNull(request(field).get(2, TimeUnit.SECONDS))
                assertTrue(facts.keys.all { it == field })
                if (field == "interruptionFilter" || field == "wifiEnabled") assertTrue(facts.containsKey(field))
            }
            assertEquals(null, request("invalid").get(1, TimeUnit.SECONDS))
            assertEquals(null, request("battery").get(1, TimeUnit.SECONDS))
            assertEquals(null, request(null).get(1, TimeUnit.SECONDS))
            assertTrue(!battery.isDone)
            assertTrue(!report.isDone)
        } finally {
            release.countDown()
        }
        val complete = requireNotNull(report.get(3, TimeUnit.SECONDS))
        assertTrue(complete["batteryPercent"] is Int)
        val power = requireNotNull(battery.get(3, TimeUnit.SECONDS))
        assertEquals(complete.filterKeys { it in setOf("batteryPercent", "charging", "plugged") }, power)
        assertEquals(power, request("battery").get(2, TimeUnit.SECONDS))
    }

    @Test
    fun readStatus_returnsRealPackageNameAndRoles() {
        val status = SystemDeviceReader(context).readStatus()

        // packageName is the real instrumented target package, not a stub.
        assertEquals(context.packageName, status.packageName)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            // Every declared launcher role is reported, in order, from the live
            // RoleManager — not the 0-length array the web stub / mock returns.
            assertEquals(
                listOf("home", "dialer", "sms", "assistant"),
                status.roles.map { it.role },
            )
            for (role in status.roles) {
                assertEquals(
                    "androidRole must match the RoleManager constant",
                    SystemDeviceReader.ROLE_MAP[role.role],
                    role.androidRole,
                )
                val manager = context.getSystemService(RoleManager::class.java)
                assertEquals(manager.isRoleAvailable(role.androidRole), role.available)
                assertEquals(manager.isRoleHeld(role.androidRole), role.held)
                assertEquals(
                    role.holders.contains(context.packageName),
                    role.held,
                )
            }
        } else {
            assertTrue("roles are empty below Android 10", status.roles.isEmpty())
        }
    }

    @Test
    fun readDeviceSettings_returnsRealBrightnessAndEveryVolumeStream() {
        val reader = SystemDeviceReader(context)
        val settings = reader.readDeviceSettings()

        // Brightness read off the live device, normalized to [0, 1].
        assertTrue(
            "brightness ${settings.brightness} must be in [0,1]",
            settings.brightness in 0.0..1.0,
        )
        assertTrue(
            "brightnessMode must be a known mode",
            settings.brightnessMode in setOf("manual", "automatic", "unknown"),
        )

        // Every audio stream is reported with real AudioManager bounds.
        assertEquals(
            SystemDeviceReader.VOLUME_STREAM_MAP.keys.toList(),
            settings.volumes.map { it.stream },
        )
        val audio = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        for (volume in settings.volumes) {
            val stream = SystemDeviceReader.VOLUME_STREAM_MAP.getValue(volume.stream)
            assertTrue(
                "${volume.stream} max ${volume.max} must be positive",
                volume.max > 0,
            )
            assertTrue(
                "${volume.stream} current ${volume.current} must be within [0, max]",
                volume.current in 0..volume.max,
            )
            // The reader's bounds match a direct, independent AudioManager read.
            assertEquals(audio.getStreamMaxVolume(stream), volume.max)
        }
    }
}
