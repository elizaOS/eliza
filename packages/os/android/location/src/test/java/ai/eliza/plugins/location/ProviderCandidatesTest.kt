package ai.eliza.plugins.location

import org.junit.Assert.assertEquals
import org.junit.Test

class ProviderCandidatesTest {
    @Test
    fun coarseOnlyGrantNeverSelectsAFineOnlyProvider() {
        for (accuracy in listOf("best", "high", "medium", "low", "passive")) {
            assertEquals(listOf("network"), providerCandidates(accuracy, fineGranted = false))
        }
    }

    @Test
    fun fineGrantKeepsTheExistingPreferenceOrder() {
        assertEquals(listOf("passive"), providerCandidates("passive", fineGranted = true))
        assertEquals(listOf("gps", "fused", "network"), providerCandidates("best", fineGranted = true))
        assertEquals(listOf("gps", "fused", "network"), providerCandidates("high", fineGranted = true))
        assertEquals(listOf("network", "fused", "gps"), providerCandidates("medium", fineGranted = true))
        assertEquals(listOf("network", "fused", "gps"), providerCandidates("low", fineGranted = true))
    }
}
