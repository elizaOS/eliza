package ai.eliza.os.agent;

import static org.junit.Assert.assertEquals;

import java.util.Map;
import org.junit.Test;

/** Device headers that name a credential never cross the channel as plain device facts. */
public final class ChannelPolicyTest {
  private static ChannelPolicy.HeaderName name(String key) {
    return ChannelPolicy.headers(Map.of(key, "value")).get(0).name();
  }

  @Test public void aCredentialWordAnywhereInTheNameIsACredential() {
    assertEquals(ChannelPolicy.HeaderName.DEVICE_CREDENTIAL, name("x-eliza-device-secret-answer"));
    assertEquals(ChannelPolicy.HeaderName.DEVICE_CREDENTIAL, name("x-eliza-device-token-value"));
    assertEquals(ChannelPolicy.HeaderName.DEVICE_CREDENTIAL, name("x-eliza-device-keypair"));
    assertEquals(ChannelPolicy.HeaderName.DEVICE_CREDENTIAL, name("x-eliza-device-apikey"));
    assertEquals(ChannelPolicy.HeaderName.DEVICE_CREDENTIAL, name("x-eliza-device-passphrase"));
    assertEquals(ChannelPolicy.HeaderName.DEVICE_FACT, name("x-eliza-device-model"));
    assertEquals(ChannelPolicy.HeaderName.DEVICE_FACT, name("x-eliza-device-keyboard-layout"));
  }
}
