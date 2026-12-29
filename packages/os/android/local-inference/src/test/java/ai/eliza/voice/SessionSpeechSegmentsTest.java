package ai.eliza.voice;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.List;
import org.junit.Test;

/** Speech segments are whole characters: a hard split never halves a surrogate pair. */
public final class SessionSpeechSegmentsTest {
  @Test public void aHardSplitKeepsASurrogatePairWhole() {
    String emoji = "\uD83D\uDE00";
    String text = "a".repeat(499) + emoji + "b".repeat(100);
    List<String> segments = SessionSpeech.segments(text);
    assertEquals(499, segments.get(0).length());
    for (String segment : segments) {
      assertFalse(Character.isHighSurrogate(segment.charAt(segment.length() - 1)));
      assertFalse(Character.isLowSurrogate(segment.charAt(0)));
      assertTrue(segment.length() <= SessionSpeech.SEGMENT_CHARS);
    }
    assertTrue(String.join("", segments).contains(emoji));
  }
}
