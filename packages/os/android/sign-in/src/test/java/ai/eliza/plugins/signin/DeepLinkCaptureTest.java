package ai.eliza.plugins.signin;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class DeepLinkCaptureTest {
    @Test public void aLinkCarryingWhitespaceIsNotAdmissible() {
        assertTrue(DeepLinkCapture.admissible("https://example.com/path?q=1"));
        assertFalse(DeepLinkCapture.admissible("\u00A0https://example.com/path"));
        assertFalse(DeepLinkCapture.admissible("https://example.com/path\u2003"));
        assertFalse(DeepLinkCapture.admissible("https://example.com/a b"));
        assertFalse(DeepLinkCapture.admissible("https://example.com/a\tb"));
        assertFalse(DeepLinkCapture.admissible("https://example.com/\u0085callback"));
        assertFalse(DeepLinkCapture.admissible("\uFEFFhttps://example.com/path"));
        assertFalse(DeepLinkCapture.admissible("https://example.com/\u200Bpath"));
        assertFalse(DeepLinkCapture.admissible("https://example.com/\uD83Dpath"));
        assertFalse(DeepLinkCapture.admissible(""));
        assertFalse(DeepLinkCapture.admissible(null));
    }
}
