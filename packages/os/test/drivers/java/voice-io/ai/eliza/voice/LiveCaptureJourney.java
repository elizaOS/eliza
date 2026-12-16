// spec/os/voice/liveCapture.md, "Story: Talk to my agent on the device without the renderer hearing my audio"; spec/os/voice/liveCapture.md, "Only a speech segment and its short pre-roll leave the capture, and nothing is stored"; spec/os/voice/liveCapture.md, "Over a playing reply, sustained voice asks the owner's agent for the words heard so far, and only those words are reported"
package ai.eliza.voice;

import java.util.Objects;

public final class LiveCaptureJourney {
  private static int checks;

  private static void equal(Object actual, Object expected) {
    checks++;
    if (!Objects.equals(actual, expected))
      throw new AssertionError("Check " + checks + ": " + actual + " != " + expected);
  }

  private static void refused(Runnable run) {
    checks++;
    try {
      run.run();
    } catch (IllegalArgumentException expected) {
      return;
    }
    throw new AssertionError("Check " + checks + ": expected IllegalArgumentException");
  }

  public static void main(String[] args) {
    refused(() -> new LiveVadGate(0, 1));
    refused(() -> new LiveVadGate(LiveVadGate.PREROLL_WINDOWS + 1, 1));
    refused(() -> new LiveVadGate(1, 0));
    refused(() -> SoFarClock.first(0));

    LiveCaptureOptions plain = LiveCaptureOptions.of(true);
    equal(plain.startWindows, LiveVadGate.START_WINDOWS);
    equal(plain.endWindows, LiveVadGate.END_WINDOWS);
    equal(plain.bargeIn, false);

    LiveCaptureOptions quick = LiveCaptureOptions.of(true, null, 160, true, null);
    equal(quick.startWindows, 2);
    equal(quick.endWindows, 5);
    equal(quick.bargeIn, true);
    equal(quick.bargeInWindows, 9);

    LiveVadGate gate = new LiveVadGate(quick.startWindows, quick.endWindows);
    equal(gate.accept(Float.NaN), LiveVadGate.Edge.NONE);
    equal(gate.accept(0.49f), LiveVadGate.Edge.NONE);
    equal(gate.speaking(), false);
    equal(gate.accept(0.5f), LiveVadGate.Edge.NONE);
    equal(gate.accept(0.6f), LiveVadGate.Edge.SPEECH_START);
    equal(gate.speaking(), true);
    for (int i = 0; i < 4; i++) equal(gate.accept(0.1f), LiveVadGate.Edge.NONE);
    equal(gate.accept(0.35f), LiveVadGate.Edge.NONE);
    for (int i = 0; i < 4; i++) equal(gate.accept(0.1f), LiveVadGate.Edge.NONE);
    equal(gate.accept(0.1f), LiveVadGate.Edge.SPEECH_END);
    equal(gate.speaking(), false);
    equal(gate.close(), false);

    SoFarClock clock = SoFarClock.first(quick.bargeInWindows);
    equal(clock.window(false, true, () -> true).ask(), false);
    for (int i = 0; i < 8; i++) {
      SoFarClock.Step step = clock.window(true, true, () -> true);
      equal(step.ask(), false);
      clock = step.taken();
    }
    SoFarClock.Step quiet = clock.window(true, false, () -> true);
    equal(quiet.ask(), false);
    clock = quiet.taken();
    SoFarClock.Step deferred = clock.window(true, true, () -> false);
    equal(deferred.ask(), false);
    clock = deferred.taken();
    SoFarClock.Step fired = clock.window(true, true, () -> true);
    equal(fired.ask(), true);
    clock = fired.taken();
    for (int i = 0; i < SoFarClock.EVERY_WINDOWS - 1; i++) {
      SoFarClock.Step step = clock.window(true, true, () -> true);
      equal(step.ask(), false);
      clock = step.taken();
    }
    SoFarClock.Step second = clock.window(true, true, () -> true);
    equal(second.ask(), true);
    clock = second.taken();
    clock = clock.window(false, false, () -> true).taken();
    equal(clock.window(true, true, () -> true).ask(), false);
    System.out.println("LiveCaptureJourney checks: " + checks);
  }
}
