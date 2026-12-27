package ai.eliza.plugins.notifications;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.fail;

import org.json.JSONObject;
import org.junit.Test;

public class NoticeRecoveryTest {
  private static JSONObject entry(Object attemptId) throws Exception {
    return new JSONObject()
        .put("scope", "owner")
        .put("proposalId", "proposal-1")
        .put("operationId", "operation-1")
        .put("phase", "applying")
        .put("attemptId", attemptId)
        .put("record", new JSONObject()
            .put("ownerId", "owner-1")
            .put("agentId", "agent-1")
            .put("sessionId", "session-1")
            .put("origin", "foreground")
            .put("installationId", "install-1")
            .put("enrollmentId", "enroll-1")
            .put("digest", "digest-1")
            .put("operation", new JSONObject().put("type", "post_notification").put("title", "Title").put("body", "Body"))
            .put("workflow", new JSONObject()));
  }

  @Test public void anExplicitNullAttemptIdWasNeverAdmitted() throws Exception {
    JSONObject entry = entry(JSONObject.NULL);
    String binding = NoticeRecovery.binding(entry, "owner", "proposal-1");
    try {
      NoticeRecovery.recover(entry, "owner", "proposal-1", binding,
          (id, bound, title, body) -> "succeeded");
      fail("an entry with no attempt id must not recover as the word null");
    } catch (IllegalStateException expected) {
      assertEquals("Notification was not admitted", expected.getMessage());
    }

    JSONObject admitted = entry("attempt-1");
    String admittedBinding = NoticeRecovery.binding(admitted, "owner", "proposal-1");
    assertEquals("terminal",
        NoticeRecovery.recover(admitted, "owner", "proposal-1", admittedBinding,
            (id, bound, title, body) -> "succeeded").getString("phase"));
  }
}
