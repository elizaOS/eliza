package ai.eliza.plugins.clock;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.time.Instant;
import java.time.ZoneId;
import org.junit.Test;

/** The device's alarm times agree with the agent's on the zone the agent keeps them in, across a change of the clocks, and an alarm is never rung ten minutes late. */
public class ClockScheduleTest {
    private static final ZoneId NEW_YORK = ZoneId.of("America/New_York");
    private static final ZoneId LONDON = ZoneId.of("Europe/London");

    private static long at(String instant) { return Instant.parse(instant).toEpochMilli(); }

    @Test public void aSkippedWallTimeRingsAsMuchLaterAsTheClocksSkip() {
        long eve = at("2027-03-13T17:00:00Z");
        assertEquals(at("2027-03-14T07:30:00Z"), ClockSchedule.nextWallTime(2, 30, 0, NEW_YORK, eve));
        assertEquals(at("2027-03-14T11:30:00Z"), ClockSchedule.nextWallTime(7, 30, 0, NEW_YORK, eve));
    }

    @Test public void aRepeatedWallTimeRingsOnceAtItsFirstOccurrence() {
        long eve = at("2027-11-06T17:00:00Z");
        long first = ClockSchedule.nextWallTime(1, 30, 0, NEW_YORK, eve);
        assertEquals(at("2027-11-07T05:30:00Z"), first);
        assertEquals(at("2027-11-08T06:30:00Z"), ClockSchedule.nextWallTime(1, 30, 0, NEW_YORK, first));
    }

    @Test public void theAlarmFollowsTheAgentsZoneNotThePhones() {
        long morning = at("2026-12-01T06:00:00Z");
        assertEquals(at("2026-12-01T12:00:00Z"), ClockSchedule.nextWallTime(7, 0, 0, NEW_YORK, morning));
        assertEquals(at("2026-12-01T07:00:00Z"), ClockSchedule.nextWallTime(7, 0, 0, LONDON, morning));
    }

    @Test public void aRepeatingAlarmRingsOnItsNextSelectedDay() {
        long tuesdayNoon = at("2026-12-01T17:00:00Z");
        int mondaysAndFridays = (1 << 1) | (1 << 5);
        assertEquals(at("2026-12-04T12:00:00Z"), ClockSchedule.nextWallTime(7, 0, mondaysAndFridays, NEW_YORK, tuesdayNoon));
    }

    @Test public void anAlarmTenMinutesPastItsTimeIsMissedAndATimerAlwaysRings() {
        long due = at("2026-12-01T12:00:00Z");
        assertTrue(ClockSchedule.audible("alarm", due, due + ClockSchedule.MISSED_AFTER_MS - 1));
        assertFalse(ClockSchedule.audible("alarm", due, due + ClockSchedule.MISSED_AFTER_MS));
        assertTrue(ClockSchedule.audible("timer", due, due + 3_600_000));
    }

    @Test public void aRingingAlertIsNotDeliveredWhileNotificationsAreBlocked() {
        assertFalse(ClockSchedule.canPost(false, 4));
        assertFalse(ClockSchedule.canPost(true, 0));
        assertFalse(ClockSchedule.canPost(false, 0));
        assertTrue(ClockSchedule.canPost(true, 4));
        assertTrue(ClockSchedule.canPost(true, 1));
    }

    @Test public void aTitleOfOnlyUnicodeSpacesFallsBackToTheKindName() {
        assertEquals("Alarm", ClockSchedule.title("alarm", "\u00A0\u202F"));
        assertEquals("Timer", ClockSchedule.title("timer", "\u2003"));
        assertEquals("Wake up", ClockSchedule.title("alarm", "Wake up"));
        assertEquals("Alarm", ClockSchedule.title("alarm", "\u0000\u0007"));
        assertEquals("Timer", ClockSchedule.title("timer", "\u0085"));
        assertEquals("Alarm", ClockSchedule.title("alarm", null));
    }
}
