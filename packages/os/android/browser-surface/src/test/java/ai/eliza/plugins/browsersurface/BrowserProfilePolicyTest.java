package ai.eliza.plugins.browsersurface;

import static org.junit.Assert.*;

import org.junit.Test;

public class BrowserProfilePolicyTest {
    @Test public void futureLastUseIsExpired() {
        long now = 1_700_000_000_000L;
        long idle = BrowserProfilePolicy.MIN_IDLE_MS;
        assertTrue(BrowserProfilePolicy.expired(now + 365L * 24 * 60 * 60 * 1000, now, idle));
        assertFalse(BrowserProfilePolicy.expired(now - idle + 1, now, idle));
        assertTrue(BrowserProfilePolicy.expired(now - idle, now, idle));
        assertTrue(BrowserProfilePolicy.expired(null, now, idle));
    }
}
