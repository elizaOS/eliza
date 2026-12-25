package ai.eliza.plugins.reminders;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

public class ReminderOccurrenceDerivationTest {
  @Test public void anExplicitNullOccurrenceIdDerivesLikeAnAbsentOne() throws Exception {
    JSONObject explicitNull = ReminderStore.deriveOccurrence(
        new JSONObject("{\"occurrenceId\":null,\"createdAt\":1000,\"at\":2000}"), "r1");
    assertTrue(explicitNull.getString("occurrenceId").startsWith("derived_"));
    JSONObject absent = ReminderStore.deriveOccurrence(
        new JSONObject("{\"createdAt\":1000,\"at\":2000}"), "r1");
    assertEquals(absent.getString("occurrenceId"), explicitNull.getString("occurrenceId"));
    JSONObject present = ReminderStore.deriveOccurrence(
        new JSONObject("{\"occurrenceId\":\"occ-1\",\"at\":2000}"), "r1");
    assertEquals("occ-1", present.getString("occurrenceId"));
  }
}
