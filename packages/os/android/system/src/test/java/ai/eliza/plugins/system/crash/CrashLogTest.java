package ai.eliza.plugins.system.crash;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;

import org.json.JSONObject;
import org.junit.Test;

public class CrashLogTest {
    @Test public void anExplicitNullErrorClassIsOmittedNotExportedAsTheWordNull() throws Exception {
        JSONObject renderer = CrashLog.redact(new JSONObject(
            "{\"at\":1,\"source\":\"renderer\",\"kind\":\"render\",\"errorClass\":null}"));
        assertFalse(renderer.has("errorClass"));
        JSONObject uncaught = CrashLog.redact(new JSONObject(
            "{\"at\":1,\"source\":\"uncaught\",\"errorClass\":null,\"rootClass\":null}"));
        assertFalse(uncaught.has("errorClass"));
        assertFalse(uncaught.has("rootClass"));
        JSONObject present = CrashLog.redact(new JSONObject(
            "{\"at\":1,\"source\":\"renderer\",\"kind\":\"render\",\"errorClass\":\"TypeError\"}"));
        assertEquals("TypeError", present.getString("errorClass"));
    }
}
