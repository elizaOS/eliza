package ai.eliza.plugins.appblocker

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AppBlockerDecisionTest {
    @Test
    fun blocksSelectedAppWhosePackageContainsLauncher() {
        assertTrue(
            AppBlockerDecision.shouldBlock(
                foregroundPackage = "com.example.launcherblocker",
                ownPackageName = "ai.eliza.app",
                homePackageName = "com.google.android.apps.nexuslauncher",
                blockedPackageNames = setOf("com.example.launcherblocker"),
            ),
        )
    }

    @Test
    fun neverBlocksOwnOrHomePackage() {
        val blocked = setOf("ai.eliza.app", "com.google.android.apps.nexuslauncher", "com.android.launcher")
        assertFalse(
            AppBlockerDecision.shouldBlock(
                "ai.eliza.app", "ai.eliza.app",
                "com.google.android.apps.nexuslauncher", blocked,
            ),
        )
        assertFalse(
            AppBlockerDecision.shouldBlock(
                "com.google.android.apps.nexuslauncher", "ai.eliza.app",
                "com.google.android.apps.nexuslauncher", blocked,
            ),
        )
        assertFalse(
            AppBlockerDecision.shouldBlock(
                "com.android.launcher", "ai.eliza.app", null, blocked,
            ),
        )
    }

    @Test
    fun doesNotBlockUnselectedApp() {
        assertFalse(
            AppBlockerDecision.shouldBlock(
                "com.example.other", "ai.eliza.app",
                "com.google.android.apps.nexuslauncher",
                setOf("com.example.launcherblocker"),
            ),
        )
    }
}
