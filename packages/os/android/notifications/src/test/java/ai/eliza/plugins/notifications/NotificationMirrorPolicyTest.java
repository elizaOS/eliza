package ai.eliza.plugins.notifications;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public class NotificationMirrorPolicyTest {
  @Test public void aBoundInsideACombiningSequenceDropsTheWholeCluster() {
    assertEquals("a", NotificationMirrorPolicy.bounded("ab\u0301c", 2));
    assertEquals("Hel", NotificationMirrorPolicy.bounded("Hello", 3));
  }

  @Test public void aBoundInsideAFlagOrZwjSequenceKeepsNoHalf() {
    assertEquals("", NotificationMirrorPolicy.bounded("\uD83C\uDDEE\uD83C\uDDE9x", 2));
    assertEquals("a", NotificationMirrorPolicy.bounded("a\uD83D\uDC69\u200D\uD83D\uDCBB", 4));
    assertEquals("a", NotificationMirrorPolicy.bounded("a\uD83D\uDC69\u200D\uD83D\uDCBB", 3));
    assertEquals("a", NotificationMirrorPolicy.bounded("a\uD83D\uDE00\u0301x", 3));
    assertEquals("a", NotificationMirrorPolicy.bounded("a\uD83D\uDE00\uDB40\uDD00x", 3));
    assertEquals("a", NotificationMirrorPolicy.bounded("a\uD83D\uDC4B\uD83C\uDFFDx", 3));
  }
}
