package ai.eliza.plugins.media;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

public final class VideoCopyEditsTest {
  @Test public void anExplicitNullBindingIsNotStarted() throws Exception {
    assertEquals("not-started", VideoCopyEdits.unsettledStatus(new JSONObject("{\"binding\":null}")));
    assertEquals("not-started", VideoCopyEdits.unsettledStatus(new JSONObject("{}")));
    assertEquals("failed", VideoCopyEdits.unsettledStatus(new JSONObject().put("binding", "b1")));
  }
}
