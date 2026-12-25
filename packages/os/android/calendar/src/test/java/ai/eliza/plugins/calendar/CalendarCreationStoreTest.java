package ai.eliza.plugins.calendar;

import static org.junit.Assert.assertEquals;

import org.json.JSONObject;
import org.junit.Test;

public final class CalendarCreationStoreTest {
  @Test public void anExplicitNullStatusIsUnknownNotTheWordNull() throws Exception {
    assertEquals("unknown", CalendarCreationStore.statusOf(new JSONObject("{\"status\":null}")));
    assertEquals("unknown", CalendarCreationStore.statusOf(new JSONObject("{}")));
    assertEquals("saved", CalendarCreationStore.statusOf(new JSONObject().put("status", "saved")));
  }
}
