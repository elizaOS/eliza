// spec/os/browser/surface/dock.md, "Opening dispatches the owned browser at a panel width that fits, and refuses with a code the app can fall back from"
package ai.eliza.plugins.browsersurface

import android.app.Activity
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class BrowserDockGeometryTest {
    @Test fun missingOwnedBrowserNeverDispatchesOrFallsBack() {
        Robolectric.buildActivity(Activity::class.java).setup().use { controller ->
            val activity = controller.get()
            val refusal = assertThrows(BrowserLaunchException::class.java) {
                BrowserDockController.open(activity, "https://example.org/", 400)
            }
            assertEquals("BROWSER_UNTRUSTED", refusal.code)
            assertNull(shadowOf(activity).nextStartedActivity)
        }
    }

    @Test fun reservesTheRequestedPanelAndMinimumBrowserWidth() {
        assertEquals(0.3125f, BrowserDockController.ratio(1280f, 400), 0.0001f)
        assertEquals(0.4f, BrowserDockController.ratio(800f, 320), 0.0001f)
        assertEquals(640f / 1120f, BrowserDockController.ratio(1120f, 640), 0.0001f)
    }
    @Test fun refusesClippedOrInvalidPanesBeforeLaunching() {
        for ((width, panel) in listOf(799f to 320, 1280f to 319, 1600f to 641, Float.NaN to 400, Float.POSITIVE_INFINITY to 400, -1f to 400)) {
            val error = assertThrows(BrowserLaunchException::class.java) { BrowserDockController.ratio(width, panel) }
            assertEquals("BROWSER_DOCK_SIZE_UNAVAILABLE", error.code)
        }
    }
}
