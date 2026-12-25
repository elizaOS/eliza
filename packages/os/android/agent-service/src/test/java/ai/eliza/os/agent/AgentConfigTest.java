// spec/agent/host/launch.md, "The launch document is accepted whole or refused whole"
package ai.eliza.os.agent;

import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.nio.charset.StandardCharsets;
import org.junit.Test;

public final class AgentConfigTest {
  private static final String CHARACTER =
      "{\"name\":\"Erine\",\"system\":\"Be helpful.\"}";
  private static final String POLICY =
      "{\"schema\":1,\"actions\":{\"allowed\":[\"chat\"]},\"plugins\":{\"load\":[\"core\"]}}";

  private static AgentConfig parseOwnKey(String baseUrl) throws Exception {
    String host = "{\"schema\":1,\"service\":\"ai.eliza.os.agent.AgentService\","
        + "\"notification\":{\"channel\":\"status\",\"title\":\"Status\",\"text\":\"Agent status\","
        + "\"failure\":{\"channel\":\"failure\",\"title\":\"Failure\",\"text\":\"Agent failed\"}},"
        + "\"routes\":[{\"method\":\"GET\",\"path\":\"/status\"}],"
        + "\"model\":{\"backend\":\"own-key\",\"ownKeyBaseUrl\":\"" + baseUrl
        + "\",\"ownKeySmall\":\"small\",\"ownKeyLarge\":\"large\"},\"embeddings\":\"none\"}";
    return AgentConfig.parse(host.getBytes(StandardCharsets.UTF_8),
        CHARACTER.getBytes(StandardCharsets.UTF_8), POLICY.getBytes(StandardCharsets.UTF_8));
  }

  private static void assertRefused(String baseUrl) {
    try {
      parseOwnKey(baseUrl);
    } catch (AgentConfig.Refused refused) {
      return;
    } catch (Exception unexpected) {
      fail("Expected Refused for " + baseUrl + " but got " + unexpected);
      return;
    }
    fail("Expected Refused for " + baseUrl);
  }

  @Test public void ipv6LiteralOwnKeyBaseUrlWithoutPortIsAdmitted() throws Exception {
    assertTrue(parseOwnKey("https://[::1]/v1").ownKey());
  }

  @Test public void ipv6LiteralOwnKeyBaseUrlWithoutPathIsAdmitted() throws Exception {
    assertTrue(parseOwnKey("https://[::1]").ownKey());
  }

  @Test public void ipv6LiteralOwnKeyBaseUrlWithPortIsAdmitted() throws Exception {
    assertTrue(parseOwnKey("https://[::1]:8080/v1").ownKey());
  }

  @Test public void hostnameOwnKeyBaseUrlIsAdmitted() throws Exception {
    assertTrue(parseOwnKey("https://own.example/v1").ownKey());
  }

  @Test public void doublePortOwnKeyBaseUrlIsRefused() {
    assertRefused("https://host:8080:90/x");
  }

  @Test public void oversizedPortOwnKeyBaseUrlIsRefused() {
    assertRefused("https://own.example:99999/v1");
  }

  @Test public void emptyPortOwnKeyBaseUrlIsRefused() {
    assertRefused("https://own.example:/v1");
  }

  @Test public void zeroPortOwnKeyBaseUrlIsRefused() {
    assertRefused("https://own.example:0/v1");
    assertRefused("https://own.example:00000/v1");
    assertRefused("https://[::1]:0/v1");
  }
}
