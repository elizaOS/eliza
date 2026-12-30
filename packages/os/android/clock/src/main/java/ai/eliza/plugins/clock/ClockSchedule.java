package ai.eliza.plugins.clock;

import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;

/** The device's time rules for the owner's alarms, on the zone the agent keeps them in. */
final class ClockSchedule {
    static final long MISSED_AFTER_MS = 600_000;

    private ClockSchedule() {}

    /** The first instant after {@code after} at hour:minute on a day of {@code daysMask} (every day when 0) in {@code zone}; a wall time the clocks skip rings as much later as they skip. */
    static long nextWallTime(int hour, int minute, int daysMask, ZoneId zone, long after) {
        LocalDate today = Instant.ofEpochMilli(after).atZone(zone).toLocalDate();
        for (int offset = 0; offset <= 7; offset++) {
            LocalDate day = today.plusDays(offset);
            int weekday = day.getDayOfWeek().getValue() % 7;
            if (daysMask != 0 && (daysMask & (1 << weekday)) == 0) continue;
            var wall = day.atTime(hour, minute);
            var offsets = zone.getRules().getValidOffsets(wall);
            long first = offsets.isEmpty() ? wall.atZone(zone).toInstant().toEpochMilli()
                : wall.toInstant(offsets.get(0)).toEpochMilli();
            if (first > after) return first;
            if (offsets.size() == 2 && offsets.get(1).equals(zone.getRules().getOffset(Instant.ofEpochMilli(after)))) {
                long second = wall.toInstant(offsets.get(1)).toEpochMilli();
                if (second > after) return second;
            }
        }
        throw new IllegalStateException("No matching Clock weekday");
    }

    /** The notification title: the alert's own, or the kind's name when it is only spaces (unicode spaces included). */
    static String title(String kind, String title) {
        if (title != null) {
            for (int i = 0; i < title.length(); i++) {
                char c = title.charAt(i);
                if (c > 0x20 && !Character.isISOControl(c) && !Character.isWhitespace(c)
                        && !Character.isSpaceChar(c)) return title;
            }
        }
        return "timer".equals(kind) ? "Timer" : "Alarm";
    }

    /** Whether a ringing alert can actually be posted: {@code notify} silently drops the notification when notifications are off for the app or its channel importance is none (0), so such an alert has not been delivered yet. */
    static boolean canPost(boolean notificationsEnabled, int channelImportance) {
        return notificationsEnabled && channelImportance > 0;
    }

    /** Whether an alert due at {@code due} still rings at {@code now}: a timer always, an alarm only within ten minutes of its due time. */
    static boolean audible(String kind, long due, long now) {
        return !"alarm".equals(kind) || now - due < MISSED_AFTER_MS;
    }
}
