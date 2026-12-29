package ai.eliza.plugins.browsersurface;

import static org.junit.Assert.*;

import org.junit.Test;

public class BrowserPageHandoffsTest {
    @Test public void dialogTextCannotReorderHowItReads() {
        assertEquals("report fdp.exe", BrowserPageHandoffs.text("report\u202efdp.exe"));
        assertEquals("a b c", BrowserPageHandoffs.text("a\u2066b\u2069c"));
        assertEquals("plain\ntext", BrowserPageHandoffs.text("plain\ntext"));
    }

    @Test public void dialogTextBoundNeverSplitsASurrogatePair() {
        String raw = "a".repeat(BrowserPageHandoffs.MAX_TEXT - 1) + "\ud83d\ude00tail";
        String bounded = BrowserPageHandoffs.text(raw);
        assertEquals(BrowserPageHandoffs.MAX_TEXT - 1, bounded.length());
        assertFalse(Character.isHighSurrogate(bounded.charAt(bounded.length() - 1)));
        String whole = "a".repeat(BrowserPageHandoffs.MAX_TEXT - 2) + "\ud83d\ude00";
        assertEquals(whole, BrowserPageHandoffs.text(whole));
    }
}
