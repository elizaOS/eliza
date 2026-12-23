package ai.eliza.plugins.gateway

import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import org.junit.Assert.assertEquals
import org.junit.Test

class GatewayDiscoveryTest {
    private fun gateway(name: String, stableId: String, host: String): JSObject =
        JSObject().apply {
            put("name", name)
            put("stableId", stableId)
            put("host", host)
            put("port", 18789)
        }

    private fun stableIds(result: JSObject): List<String> {
        val gateways = result.getJSArray("gateways") ?: JSArray()
        return (0 until gateways.length()).map { gateways.getJSONObject(it).getString("stableId") }
    }

    @Test
    fun sameNameGatewaysKeepOneOrderHoweverTheyArrive() {
        val first = gateway("Eliza", "b", "192.168.1.9")
        val second = gateway("eliza", "a", "192.168.1.8")
        assertEquals(listOf("a", "b"), stableIds(GatewayDiscovery.buildDiscoveryResult(listOf(first, second), true)))
        assertEquals(listOf("a", "b"), stableIds(GatewayDiscovery.buildDiscoveryResult(listOf(second, first), true)))
    }
}
