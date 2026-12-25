package ai.eliza.plugins.clock;

import static org.junit.Assert.assertEquals;

import org.json.JSONObject;
import org.junit.Test;

public class ClockAlertsTest {
    @Test public void anExplicitNullRemoteIdFallsBackLikeAnAbsentOne() throws Exception {
        assertEquals("alarm-7", ClockAlerts.remoteIdOf(new JSONObject("{\"remoteId\":null}"), "alarm", 7));
        assertEquals("alarm-7", ClockAlerts.remoteIdOf(new JSONObject("{}"), "alarm", 7));
        assertEquals("remote-1", ClockAlerts.remoteIdOf(new JSONObject("{\"remoteId\":\"remote-1\"}"), "alarm", 7));
    }
}
