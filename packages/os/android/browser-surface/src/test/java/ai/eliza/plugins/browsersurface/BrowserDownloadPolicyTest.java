package ai.eliza.plugins.browsersurface;

import static org.junit.Assert.*;

import org.junit.Test;

public class BrowserDownloadPolicyTest {
    @Test public void dataAddressBeyondFetchedAddressCapIsWithinCapture() {
        String raw = "data:application/pdf;base64," + "QUJD".repeat(10000);
        assertTrue(raw.length() > 8192);
        assertTrue(BrowserDownloadPolicy.dataWithinCapture(raw));
        assertEquals(30000, BrowserDownloadPolicy.decodeData(raw).length);
    }

    @Test public void onlyPlainDataAddressesAreWithinCapture() {
        assertTrue(BrowserDownloadPolicy.dataWithinCapture("data:text/plain,hello"));
        assertFalse(BrowserDownloadPolicy.dataWithinCapture(null));
        assertFalse(BrowserDownloadPolicy.dataWithinCapture("https://example.com/file.pdf"));
        assertFalse(BrowserDownloadPolicy.dataWithinCapture("data:text/plain,hel\nlo"));
        assertFalse(BrowserDownloadPolicy.dataWithinCapture("data:text/plain,hel\u007flo"));
    }
}
