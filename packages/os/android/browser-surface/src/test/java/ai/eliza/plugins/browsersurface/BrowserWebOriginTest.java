package ai.eliza.plugins.browsersurface;

import static org.junit.Assert.*;

import org.junit.Test;

public class BrowserWebOriginTest {
    @Test public void trailingRootDotCanonicalizesToTheSameOrigin() {
        assertEquals("https://example.com", BrowserWebOrigin.of("https://example.com./a?b=c"));
        assertEquals("https://example.com:8443", BrowserWebOrigin.of("https://EXAMPLE.com.:8443/a"));
        assertTrue(BrowserWebOrigin.sameOrigin("https://example.com./a", "https://example.com/b"));
        assertEquals("example.com", BrowserWebOrigin.host("https://example.com./a"));
    }

    @Test public void clearSiteMatchesDottedHostsAndSites() {
        assertTrue(BrowserWebOrigin.withinSite("https://example.com.", "example.com"));
        assertTrue(BrowserWebOrigin.withinSite("https://sub.example.com.", "example.com"));
        assertTrue(BrowserWebOrigin.withinSite("https://example.com", "example.com."));
        assertFalse(BrowserWebOrigin.withinSite("https://notexample.com.", "example.com"));
        assertFalse(BrowserWebOrigin.withinSite("https://example.com.evil.test.", "example.com"));
    }

    @Test public void ipv6AndDefaultPortHandlingAreUnchanged() {
        assertEquals("https://[::1]:8443", BrowserWebOrigin.of("https://[::1]:8443/a"));
        assertEquals("https://example.com", BrowserWebOrigin.of("https://example.com:443/a"));
        assertNull(BrowserWebOrigin.of("https://./a"));
    }
}
