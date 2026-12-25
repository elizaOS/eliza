package ai.eliza.plugins.browsersurface;

import static org.junit.Assert.*;

import org.json.JSONObject;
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

    @Test public void explicitNullPersistedTextRestoresAsAbsentNotTheWordNull() throws Exception {
        JSONObject item = new JSONObject("{\"name\":null,\"origin\":null,\"uri\":null}");
        assertNull(BrowserDownloadPolicy.persistedText(item, "name"));
        assertNull(BrowserDownloadPolicy.persistedText(item, "origin"));
        assertNull(BrowserDownloadPolicy.persistedText(item, "uri"));
        assertNull(BrowserDownloadPolicy.persistedText(item, "missing"));
        JSONObject real = new JSONObject("{\"name\":\"a.pdf\",\"uri\":\"content://x/1\"}");
        assertEquals("a.pdf", BrowserDownloadPolicy.persistedText(real, "name"));
        assertEquals("content://x/1", BrowserDownloadPolicy.persistedText(real, "uri"));
        // A restored entry with no saved uri is a finished entry without a file, not one at "null".
        BrowserDownloadPolicy.Entry entry = new BrowserDownloadPolicy.Entry(7,
            BrowserDownloadPolicy.persistedText(item, "name"),
            BrowserDownloadPolicy.persistedText(item, "origin"),
            false, null, BrowserDownloadPolicy.persistedText(item, "uri"), false, false);
        assertEquals("download", entry.name);
        assertNull(entry.origin);
        assertNull(entry.uri);
    }
}
