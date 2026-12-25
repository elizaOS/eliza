package ai.eliza.plugins.media;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

public final class RecordingStoreTest {
  @Test public void anExplicitNullReceiptIsUnknown() throws Exception {
    assertEquals("unknown", RecordingStore.receiptOf(new JSONObject("{\"op\":null}"), "op"));
    assertEquals("unknown", RecordingStore.receiptOf(new JSONObject("{}"), "op"));
    assertEquals("unknown", RecordingStore.receiptOf(null, "op"));
    assertEquals("removed", RecordingStore.receiptOf(new JSONObject().put("op", "removed"), "op"));
  }
}
