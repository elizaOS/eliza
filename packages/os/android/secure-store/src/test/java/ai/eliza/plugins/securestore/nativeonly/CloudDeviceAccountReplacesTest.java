package ai.eliza.plugins.securestore.nativeonly;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import org.json.JSONObject;
import org.junit.Test;

public final class CloudDeviceAccountReplacesTest {
  @Test public void anExplicitNullReplacesIsNoToken() throws Exception {
    assertNull(CloudDeviceAccount.replaces(new JSONObject("{\"replaces\":null}")));
    assertNull(CloudDeviceAccount.replaces(new JSONObject("{}")));
    assertEquals("tok-old", CloudDeviceAccount.replaces(new JSONObject().put("replaces", "tok-old")));
    // Blank / non-string replaces names no token (red on any org.json: optString would return "" / "123").
    assertNull(CloudDeviceAccount.replaces(new JSONObject("{\"replaces\":\"\"}")));
    assertNull(CloudDeviceAccount.replaces(new JSONObject("{\"replaces\":\"  \"}")));
    assertNull(CloudDeviceAccount.replaces(new JSONObject("{\"replaces\":123}")));
    assertEquals("tok-old", CloudDeviceAccount.replaces(new JSONObject().put("replaces", " tok-old ")));
    assertEquals("tok-old", CloudDeviceAccount.replaces(new JSONObject().put("replaces", "\u00A0tok-old\u00A0")));
    assertNull(CloudDeviceAccount.replaces(new JSONObject().put("replaces", "\u00A0")));
    assertEquals("tok-old", CloudDeviceAccount.replaces(new JSONObject().put("replaces", "\uFEFFtok-old")));
    assertEquals("tok-old", CloudDeviceAccount.replaces(new JSONObject().put("replaces", "\u200Btok-old\u200B")));
    assertNull(CloudDeviceAccount.replaces(new JSONObject().put("replaces", "\uFEFF")));
    assertNull(CloudDeviceAccount.replaces(new JSONObject().put("replaces", "\u200B")));
    assertEquals("tok-old", CloudDeviceAccount.replaces(new JSONObject().put("replaces", "\u200Ctok-old\u2060")));
    assertEquals("tok-old", CloudDeviceAccount.replaces(new JSONObject().put("replaces", "\u00ADtok-old\u00AD")));
    assertNull(CloudDeviceAccount.replaces(new JSONObject().put("replaces", "\u200C")));
    assertNull(CloudDeviceAccount.replaces(new JSONObject().put("replaces", "\u2060")));
    assertNull(CloudDeviceAccount.replaces(new JSONObject().put("replaces", "\u00AD")));
  }
}
