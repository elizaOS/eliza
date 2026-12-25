package ai.eliza.plugins.securestore.nativeonly;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

public final class CloudDeviceAccountTest {
  @Test public void anExplicitNullCredentialIdIsNotCanonical() throws Exception {
    assertFalse(CloudDeviceAccount.canonical(new JSONObject("{\"credentialId\":null}")));
    assertFalse(CloudDeviceAccount.canonical(new JSONObject("{}")));
    assertTrue(CloudDeviceAccount.canonical(new JSONObject().put("credentialId", "c1")));
  }
}
