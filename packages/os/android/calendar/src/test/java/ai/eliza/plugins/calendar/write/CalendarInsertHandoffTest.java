package ai.eliza.plugins.calendar.write;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

public final class CalendarInsertHandoffTest {
  @Test public void anExplicitNullRruleIsNoRule() throws Exception {
    assertEquals("", CalendarInsertHandoff.ruleOf(new JSONObject("{\"rrule\":null}")));
    assertEquals("", CalendarInsertHandoff.ruleOf(new JSONObject("{}")));
    assertEquals("FREQ=DAILY", CalendarInsertHandoff.ruleOf(new JSONObject().put("rrule", "FREQ=DAILY")));
  }
}
