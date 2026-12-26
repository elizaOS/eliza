package ai.eliza.plugins.signin;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import org.json.JSONObject;
import org.junit.Test;

public class SharedPasswordBackupExplicitNullTest {
  @Test
  public void explicitNullChallengeIdReadsAsEmpty() throws Exception {
    assertEquals("", SharedPasswordBackup.challengeId(new JSONObject("{\"challengeId\":null}")));
    assertEquals("", SharedPasswordBackup.challengeId(new JSONObject("{}")));
    assertEquals("ch-1", SharedPasswordBackup.challengeId(new JSONObject("{\"challengeId\":\"ch-1\"}")));
  }

  @Test
  public void explicitNullScopeAndOwnerReadAsNull() throws Exception {
    JSONObject body = new JSONObject("{\"scope\":null,\"ownerId\":null}");
    assertNull(SharedPasswordBackup.nullableString(body, "scope"));
    assertNull(SharedPasswordBackup.nullableString(body, "ownerId"));
    assertEquals("s", SharedPasswordBackup.nullableString(new JSONObject("{\"scope\":\"s\"}"), "scope"));
  }
}
