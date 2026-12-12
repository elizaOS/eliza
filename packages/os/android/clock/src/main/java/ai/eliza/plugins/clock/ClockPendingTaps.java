package ai.eliza.plugins.clock;

import java.util.ArrayDeque;
import java.util.Deque;

/** Ringing alerts the owner tapped, in tap order, until the app consumes each one. Two alerts tapped before the app polls must both be delivered; a single slot would silently drop the first. */
final class ClockPendingTaps {
    record Tap(String kind, String remoteId, String token) {}

    private final Deque<Tap> taps = new ArrayDeque<>();

    void offer(Tap tap) {
        if (taps.stream().noneMatch(pending -> pending.token().equals(tap.token()))) taps.addLast(tap);
    }

    Tap peek() { return taps.peekFirst(); }

    boolean consume(String token) {
        return taps.removeIf(pending -> pending.token().equals(token));
    }
}
