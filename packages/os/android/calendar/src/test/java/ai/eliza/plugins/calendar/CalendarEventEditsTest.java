package ai.eliza.plugins.calendar;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class CalendarEventEditsTest {
  @Test
  public void updateRejectsNullOptionsBeforeTouchingProvider() {
    IllegalArgumentException error =
        assertThrows(
            IllegalArgumentException.class,
            () -> CalendarEventEdits.update(null, 1L, "rev-1", null));
    assertTrue(error.getMessage().contains("single event"));
  }

  @Test
  public void deleteRejectsBlankRevisionBeforeTouchingProvider() {
    IllegalArgumentException empty =
        assertThrows(
            IllegalArgumentException.class, () -> CalendarEventEdits.delete(null, 1L, ""));
    IllegalArgumentException missing =
        assertThrows(
            IllegalArgumentException.class, () -> CalendarEventEdits.delete(null, 1L, null));
    assertTrue(empty.getMessage().contains("revision"));
    assertTrue(missing.getMessage().contains("revision"));
  }

  @Test
  public void snapshotRejectsNonPositiveEventId() {
    IllegalArgumentException zero =
        assertThrows(
            IllegalArgumentException.class, () -> CalendarEventEdits.snapshot(null, 0L));
    IllegalArgumentException negative =
        assertThrows(
            IllegalArgumentException.class, () -> CalendarEventEdits.snapshot(null, -7L));
    assertTrue(zero.getMessage().contains("Invalid event"));
    assertTrue(negative.getMessage().contains("Invalid event"));
  }

  @Test
  public void refusedExposesReasonAndMessage() {
    CalendarEventEdits.Refused gone = new CalendarEventEdits.Refused(CalendarEventEdits.Reason.GONE, null);
    CalendarEventEdits.Refused changed = new CalendarEventEdits.Refused(CalendarEventEdits.Reason.CHANGED, null);
    assertEquals(CalendarEventEdits.Reason.GONE, gone.reason);
    assertEquals(CalendarEventEdits.Reason.CHANGED, changed.reason);
    assertTrue(gone.getMessage().contains("GONE"));
    assertTrue(changed.getMessage().contains("CHANGED"));
  }
}
