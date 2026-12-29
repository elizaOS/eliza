package ai.eliza.plugins.browsersurface;

import static org.junit.Assert.*;

import org.junit.Test;

public class BrowserEffectWatchTest {
    private static String verdict(String origin, String requestUrl) {
        BrowserEffectWatch watch = new BrowserEffectWatch();
        watch.arm(origin, "scope", "click", 1000, 100000, false, null, null);
        watch.observe(requestUrl, "GET", false, 2000);
        return watch.read("scope", BrowserEffectWatch.Handoff.NONE);
    }

    @Test public void crossIpGetAfterClickIsAViolation() {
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
    @Test public void grantedCommitSpelledWithTheDefaultPortIsTheSameAddress() {
        BrowserEffectWatch watch = new BrowserEffectWatch();
        watch.arm("https://bank.example", "scope", "click", 1000, 100000, true,
                "https://bank.example:443/commit", "POST");
        watch.observe("https://bank.example/commit", "POST", false, 2000);
        assertNull(watch.read("scope", BrowserEffectWatch.Handoff.NONE));
    }

    @Test public void grantedCommitAtAnotherPortIsNotTheSameAddress() {
        BrowserEffectWatch watch = new BrowserEffectWatch();
        watch.arm("https://bank.example", "scope", "click", 1000, 100000, true,
                "https://bank.example:8443/commit", "POST");
        watch.observe("https://bank.example/commit", "POST", false, 2000);
        assertEquals("request", watch.read("scope", BrowserEffectWatch.Handoff.NONE));
    }
}
