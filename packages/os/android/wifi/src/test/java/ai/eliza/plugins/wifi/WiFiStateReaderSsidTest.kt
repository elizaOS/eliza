package ai.eliza.plugins.wifi

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** JVM tests for tying a reported SSID to the network it describes. */
class WiFiStateReaderSsidTest {
    @Test
    fun ownDisclosedNameWinsOverStationName() {
        assertEquals("cafe", WiFiStateReader.tiedSsid("\"cafe\"", false, "home"))
        assertEquals("cafe", WiFiStateReader.tiedSsid("\"cafe\"", true, "home"))
    }

    @Test
    fun stationNameOnlyCountsForTheSoleWifiNetwork() {
        assertNull(WiFiStateReader.tiedSsid("<unknown ssid>", false, "home"))
        assertNull(WiFiStateReader.tiedSsid(null, false, "home"))
        assertEquals("home", WiFiStateReader.tiedSsid("<unknown ssid>", true, "home"))
        assertEquals("home", WiFiStateReader.tiedSsid(null, true, "home"))
    }

    @Test
    fun undisclosedEverywhereStaysNull() {
        assertNull(WiFiStateReader.tiedSsid(null, true, null))
        assertNull(WiFiStateReader.tiedSsid("<unknown ssid>", false, null))
    }
}
