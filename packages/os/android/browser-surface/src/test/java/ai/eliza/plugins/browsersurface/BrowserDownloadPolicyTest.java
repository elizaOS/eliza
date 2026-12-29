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

    @Test public void aDeclaredTypeWithParametersReadsAsItsEssence() {
        assertEquals("text/csv", BrowserDownloadPolicy.mimeEssence("text/csv;charset=utf-8"));
        assertEquals("application/pdf",
            BrowserDownloadPolicy.mimeEssence("application/pdf; charset=binary"));
        assertEquals("text/csv", BrowserDownloadPolicy.mimeEssence(" Text/CSV ; Charset=UTF-8"));
        assertEquals("text/csv", BrowserDownloadPolicy.mimeEssence("text/csv"));
        assertNull(BrowserDownloadPolicy.mimeEssence("not a mime; x=1"));
        assertNull(BrowserDownloadPolicy.mimeEssence(null));
        assertNull(BrowserDownloadPolicy.mimeEssence(""));
    }

    @Test public void onlyPlainDataAddressesAreWithinCapture() {
        assertTrue(BrowserDownloadPolicy.dataWithinCapture("data:text/plain,hello"));
        assertFalse(BrowserDownloadPolicy.dataWithinCapture(null));
        assertFalse(BrowserDownloadPolicy.dataWithinCapture("https://example.com/file.pdf"));
        assertFalse(BrowserDownloadPolicy.dataWithinCapture("data:text/plain,hel\nlo"));
        assertFalse(BrowserDownloadPolicy.dataWithinCapture("data:text/plain,hel\u007flo"));
    }
}
