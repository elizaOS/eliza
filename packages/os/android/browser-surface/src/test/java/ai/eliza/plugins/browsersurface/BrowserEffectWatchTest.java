package ai.eliza.plugins.browsersurface;

import static org.junit.Assert.*;

import org.junit.Test;

/** The Java watch decides "same site" as effect-watch.mjs does. */
public class BrowserEffectWatchTest {
    private static String verdict(String origin, String requestUrl) {
        BrowserEffectWatch watch = new BrowserEffectWatch();
        watch.arm(origin, "scope", "click", 1000, 100000, false, null, null);
        watch.observe(requestUrl, "GET", false, 2000);
        return watch.read("scope", BrowserEffectWatch.Handoff.NONE);
    }

    @Test public void crossIpGetAfterClickIsAViolation() {
        // 192.168.1.1 and 10.0.1.1 share the label tail "1.1"; IP literals
        // are never same-site by tail (effect-watch.mjs sameSite).
        assertEquals("request", verdict("https://192.168.1.1", "https://10.0.1.1/collect"));
        assertEquals("request", verdict("https://127.0.0.1", "https://10.0.0.1/collect"));
    }

    @Test public void sameIpGetAfterClickIsNotAViolation() {
        assertNull(verdict("https://192.168.1.1", "https://192.168.1.1/app.js"));
    }

    @Test public void trailingDotAndCaseDoNotMakeAnotherSite() {
        assertNull(verdict("https://bank.example", "https://api.bank.example./data"));
        assertNull(verdict("https://bank.example", "https://API.BANK.EXAMPLE/data"));
    }

    @Test public void crossSiteGetAfterClickIsStillAViolation() {
        assertEquals("request", verdict("https://bank.example", "https://tracker.other.example/collect"));
    }
}
