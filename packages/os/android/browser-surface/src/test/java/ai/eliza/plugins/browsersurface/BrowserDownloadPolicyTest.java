package ai.eliza.plugins.browsersurface;

import static org.junit.Assert.*;

import java.util.ArrayList;
import java.util.List;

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

    @Test public void restoreKeepsOnlyNewestEntriesUpToTheCap() {
        List<BrowserDownloadPolicy.Entry> saved = new ArrayList<>();
        for (long id = 1; id <= BrowserDownloadPolicy.History.MAX_ENTRIES + 1; id++)
            saved.add(new BrowserDownloadPolicy.Entry(id, "file-" + id + ".pdf", "https://example.com", false, null));
        BrowserDownloadPolicy.History history = new BrowserDownloadPolicy.History();
        history.restore(saved);
        assertEquals(BrowserDownloadPolicy.History.MAX_ENTRIES, history.all().size());
        assertNull(history.get(1));
        assertNotNull(history.get(BrowserDownloadPolicy.History.MAX_ENTRIES + 1));
        assertEquals(BrowserDownloadPolicy.History.MAX_ENTRIES, history.persistable().size());
    }
}
