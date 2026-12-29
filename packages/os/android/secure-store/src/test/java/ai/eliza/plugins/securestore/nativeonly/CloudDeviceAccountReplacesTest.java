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
  }
}
