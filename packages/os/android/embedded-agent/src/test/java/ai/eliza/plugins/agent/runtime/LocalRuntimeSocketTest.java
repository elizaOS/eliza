package ai.eliza.plugins.agent.runtime;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

public final class LocalRuntimeSocketTest {
  @Test public void aCompleteFrameWithAnExplicitNullErrorHasNotFailed() throws Exception {
    assertFalse(LocalRuntimeSocket.failed(new JSONObject("{\"error\":null}")));
    assertFalse(LocalRuntimeSocket.failed(new JSONObject("{}")));
    assertTrue(LocalRuntimeSocket.failed(new JSONObject().put("error", "boom")));
  }
}
