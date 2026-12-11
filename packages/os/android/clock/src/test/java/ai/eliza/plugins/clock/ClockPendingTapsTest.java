package ai.eliza.plugins.clock;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class ClockPendingTapsTest {
    @Test public void twoTapsAreDeliveredInTapOrder() {
        var pending = new ClockPendingTaps();
        pending.offer(new ClockPendingTaps.Tap("alarm", "alarm-1", "token-a"));
        pending.offer(new ClockPendingTaps.Tap("timer", "timer-2", "token-b"));
        assertEquals("token-a", pending.peek().token());
        assertTrue(pending.consume("token-a"));
        assertEquals("token-b", pending.peek().token());
        assertTrue(pending.consume("token-b"));
        assertNull(pending.peek());
    }

    @Test public void aRepeatedTapAndAnUnknownConsumeChangeNothing() {
        var pending = new ClockPendingTaps();
        pending.offer(new ClockPendingTaps.Tap("alarm", "alarm-1", "token-a"));
        pending.offer(new ClockPendingTaps.Tap("alarm", "alarm-1", "token-a"));
        assertFalse(pending.consume("token-stale"));
        assertEquals("token-a", pending.peek().token());
        assertTrue(pending.consume("token-a"));
        assertNull(pending.peek());
    }
}
