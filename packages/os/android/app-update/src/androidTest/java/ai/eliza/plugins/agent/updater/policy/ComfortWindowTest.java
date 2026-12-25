package ai.eliza.plugins.agent.updater.policy;

import java.time.Duration;
import java.time.LocalDateTime;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.time.ZonedDateTime;

/** The comfort window across a daylight-saving overlap: the repeated hour opens and ends twice. */
public final class ComfortWindowTest {
 private static int assertions;
 private static void check(boolean value) { assertions++; if (!value) throw new AssertionError(); }

 public static void main(String[] args) {
  ZoneId newYork = ZoneId.of("America/New_York");
  // 2026-11-01 fall back: 01:00-02:00 happens in EDT (-04:00) and again in EST (-05:00).
  OtaPolicy opensInRepeatedHour = new OtaPolicy.Builder().window(90, 300).build();
  ZonedDateTime secondPass = ZonedDateTime.ofLocal(
      LocalDateTime.of(2026, 11, 1, 1, 15), newYork, ZoneOffset.ofHours(-5));
  check(ComfortWindow.untilOpen(opensInRepeatedHour, secondPass).equals(Duration.ofMinutes(15)));
  ZonedDateTime firstPass = ZonedDateTime.ofLocal(
      LocalDateTime.of(2026, 11, 1, 1, 15), newYork, ZoneOffset.ofHours(-4));
  check(ComfortWindow.untilOpen(opensInRepeatedHour, firstPass).equals(Duration.ofMinutes(15)));
  // A window ending in the repeated hour ends on both passes, so both count as missed.
  OtaPolicy endsInRepeatedHour = new OtaPolicy.Builder().window(30, 90).build();
  ZonedDateTime from = ZonedDateTime.of(2026, 10, 31, 12, 0, 0, 0, newYork);
  ZonedDateTime to = ZonedDateTime.of(2026, 11, 1, 3, 0, 0, 0, newYork);
  check(ComfortWindow.windowsEnded(endsInRepeatedHour, from, to, 10) == 2);
  // Ordinary days are unchanged.
  check(ComfortWindow.untilOpen(OtaPolicy.DEFAULTS,
      ZonedDateTime.of(2026, 6, 1, 1, 15, 0, 0, newYork)).equals(Duration.ofMinutes(45)));
  check(ComfortWindow.untilOpen(OtaPolicy.DEFAULTS,
      ZonedDateTime.of(2026, 6, 1, 3, 0, 0, 0, newYork)).equals(Duration.ZERO));
  System.out.println("ComfortWindowTest: " + assertions + " assertions passed");
 }
}
