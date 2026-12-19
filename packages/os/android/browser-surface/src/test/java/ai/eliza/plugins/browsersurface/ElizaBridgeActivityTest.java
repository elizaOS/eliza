// spec/os/android/bridge.md, "A new page never loads mixed content, and a dead page is never used again"; spec/os/android/bridge.md, "Renderer death destroys the dead page and recreates the Activity on its next start"; spec/os/android/bridge.md, "A stopped page is paused and a started page resumes"
package ai.eliza.plugins.browsersurface;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNotSame;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;
import static org.robolectric.Shadows.shadowOf;

import android.content.pm.PackageInfo;
import android.os.Looper;
import android.webkit.WebSettings;
import android.webkit.WebView;

import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowWebView;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public final class ElizaBridgeActivityTest {
    public static final class ConsumerActivity extends ElizaBridgeActivity {
        private int rendererLosses;

        @Override
        protected void onRendererGone() {
            rendererLosses++;
        }
    }

    @Before
    public void installWebViewProvider() {
        PackageInfo provider = new PackageInfo();
        provider.packageName = "com.android.webview";
        provider.versionName = "150.0.0.0";
        ShadowWebView.setCurrentWebViewPackage(provider);
    }

    @Test
    public void stoppedPageWaitsForRestartToReplaceItsRenderer() {
        try (var controller = Robolectric.buildActivity(ConsumerActivity.class).setup()) {
            var activity = controller.get();
            var page = livePage(activity);
            controller.pause();
            assertFalse(shadowOf(page).wasOnPauseCalled());
            controller.stop();
            assertTrue(shadowOf(page).wasOnPauseCalled());
            loseRenderer(activity, page);
            shadowOf(Looper.getMainLooper()).idle();
            assertSame(activity, controller.get());
            controller.restart().start().resume().visible();
            shadowOf(Looper.getMainLooper()).idle();
            assertNotSame(activity, controller.get());
            assertNotSame(page, livePage(controller.get()));
        }
    }

    @Test
    public void visiblePageReplacesItsRendererImmediately() {
        try (var controller = Robolectric.buildActivity(ConsumerActivity.class).setup()) {
            var activity = controller.get();
            var page = livePage(activity);
            var client = page.getWebViewClient();
            loseRenderer(activity, page);
            assertTrue(client.onRenderProcessGone(page, null));
            assertEquals(1, activity.rendererLosses);
            shadowOf(Looper.getMainLooper()).idle();
            var replacement = controller.get();
            assertNotSame(activity, replacement);
            assertNotSame(page, livePage(replacement));
            assertFalse(shadowOf(page).wasOnPauseCalled());
        }
    }

    private static WebView livePage(ElizaBridgeActivity activity) {
        assertFalse(activity.isRendererGone());
        WebView page = activity.getBridge().getWebView();
        assertNotNull(page.getParent());
        assertTrue(shadowOf(page).wasOnResumeCalled());
        assertEquals(WebSettings.MIXED_CONTENT_NEVER_ALLOW, page.getSettings().getMixedContentMode());
        return page;
    }

    private static void loseRenderer(ConsumerActivity activity, WebView page) {
        assertTrue(page.getWebViewClient().onRenderProcessGone(page, null));
        assertTrue(activity.isRendererGone());
        assertEquals(1, activity.rendererLosses);
        assertNull(page.getParent());
        assertTrue(shadowOf(page).wasDestroyCalled());
    }
}
