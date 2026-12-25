package ai.eliza.os.agent;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import org.json.JSONObject;
import org.junit.Test;

public final class AgentSocketClientTest {
  @Test public void aCompleteFrameWithAnExplicitNullErrorHasNoError() throws Exception {
    assertNull(AgentSocketClient.completeError(new JSONObject("{\"error\":null}"), false));
    assertNull(AgentSocketClient.completeError(new JSONObject("{}"), false));
    assertEquals("boom", AgentSocketClient.completeError(new JSONObject().put("error", "boom"), false));
    assertEquals("incomplete_event", AgentSocketClient.completeError(new JSONObject("{\"error\":null}"), true));
  }
}
