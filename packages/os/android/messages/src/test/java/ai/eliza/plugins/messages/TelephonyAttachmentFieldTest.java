package ai.eliza.plugins.messages;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import org.json.JSONObject;
import org.junit.Test;

public class TelephonyAttachmentFieldTest {
  @Test public void anExplicitNullAttachmentFieldIsMissing() throws Exception {
    JSONObject a = new JSONObject("{\"contentType\":null,\"name\":null,\"sha256\":null,\"data\":null}");
    assertNull(TelephonyPlugin.attachmentField(a, "contentType"));
    assertNull(TelephonyPlugin.attachmentField(a, "name"));
    assertNull(TelephonyPlugin.attachmentField(a, "sha256"));
    assertNull(TelephonyPlugin.attachmentField(a, "data"));
    assertNull(TelephonyPlugin.attachmentField(new JSONObject("{}"), "name"));
    assertEquals("a.png", TelephonyPlugin.attachmentField(new JSONObject("{\"name\":\"a.png\"}"), "name"));
  }
}
