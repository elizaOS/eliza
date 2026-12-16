// spec/agent/access/auth.md, "An approval of scheduled Messages names the launch, owner, device, and exact review"
package ai.eliza.os.agent;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import org.junit.Test;

public final class ScheduledMessagesReviewPluginTest {
  @Test public void smallRevisionAndRevokeZeroArriveAsJsonIntegers() throws Exception {
    var revocation = call("revoke", "2", "0");
    assertEquals(Integer.class, revocation.getData().get("revision").getClass());
    assertEquals(Integer.class, revocation.getData().get("grantExpiresAt").getClass());
    assertEquals(new AgentService.ScheduledMessagesReviewSelection("trigger", 2L, "chat",
      AgentService.ScheduledMessagesReviewDecision.REVOKE, 0L), AgentPlugin.scheduledMessagesSelection(revocation));
  }

  @Test public void authorizationAcceptsSmallRevisionAndBoundedLongValues() throws Exception {
    var approval = call("authorize", "1", "1796399999000");
    assertEquals(Integer.class, approval.getData().get("revision").getClass());
    assertEquals(Long.class, approval.getData().get("grantExpiresAt").getClass());
    assertEquals(new AgentService.ScheduledMessagesReviewSelection("trigger", 1L, "chat",
      AgentService.ScheduledMessagesReviewDecision.AUTHORIZE, 1_796_399_999_000L), AgentPlugin.scheduledMessagesSelection(approval));
    assertEquals(2_147_483_648L, AgentPlugin.scheduledMessagesSelection(call("revoke", "2147483648", "0")).revision());
  }

  @Test public void inexactOrOutOfRangeWireValuesNeverSelectAReview() throws Exception {
    for (String invalid : new String[]{"0", "-1", "1.25", "\"1\"", "null", "9007199254740992"}) {
      assertNull(AgentPlugin.scheduledMessagesSelection(call("authorize", invalid, "1796399999000")));
      assertNull(AgentPlugin.scheduledMessagesSelection(call("authorize", "1", invalid)));
    }
    assertNull(AgentPlugin.scheduledMessagesSelection(call("revoke", "1", "1796399999000")));
    assertNull(AgentPlugin.scheduledMessagesSelection(call("revoke", "1", "-1")));
    assertNull(AgentPlugin.scheduledMessagesSelection(call("approve", "1", "1796399999000")));
  }

  private static PluginCall call(String decision, String revisionJson, String expiryJson) throws Exception {
    var data = new JSObject("""
      {"triggerId":"trigger","conversationId":"chat","decision":"%s","revision":%s,"grantExpiresAt":%s}
      """.formatted(decision, revisionJson, expiryJson));
    return new PluginCall(null, "ElizaAgent", "1", "reviewScheduledMessages", data);
  }
}
