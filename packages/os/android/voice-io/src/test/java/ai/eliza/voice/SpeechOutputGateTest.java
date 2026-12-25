package ai.eliza.voice;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.List;
import org.junit.Test;

public final class SpeechOutputGateTest {
  private static SpeechOutputGate speakingAndListening() {
    SpeechOutputGate gate = new SpeechOutputGate();
    assertEquals(List.of(), gate.openListening(() -> true));
    assertEquals(List.of(), gate.startSpeech(() -> true));
    return gate;
  }

  @Test public void aCanDuckLossEndingAPauseReportsTheDuck() {
    SpeechOutputGate gate = speakingAndListening();
    assertEquals(
        List.of(SpeechOutputGate.Notice.STOP_PLAYBACK, SpeechOutputGate.Notice.PAUSE_LISTENING),
        gate.focusChanged(SpeechAudioFocusPolicy.Event.LOSS_TRANSIENT));
    assertTrue(gate.paused());
    // Listening resumes ducked, so the duck is reported with the resume:
    // hosts set playback volume only from these notices.
    assertEquals(
        List.of(SpeechOutputGate.Notice.RESUME_LISTENING, SpeechOutputGate.Notice.DUCK_VOLUME),
        gate.focusChanged(SpeechAudioFocusPolicy.Event.LOSS_TRANSIENT_CAN_DUCK));
    assertTrue(gate.ducked());
    assertEquals(
        List.of(SpeechOutputGate.Notice.RESTORE_VOLUME),
        gate.focusChanged(SpeechAudioFocusPolicy.Event.GAIN));
    assertFalse(gate.ducked());
  }

  @Test public void aGainEndingAPauseResumesWithoutADuck() {
    SpeechOutputGate gate = speakingAndListening();
    gate.focusChanged(SpeechAudioFocusPolicy.Event.LOSS_TRANSIENT);
    assertEquals(
        List.of(SpeechOutputGate.Notice.RESUME_LISTENING),
        gate.focusChanged(SpeechAudioFocusPolicy.Event.GAIN));
    assertFalse(gate.ducked());
  }

  @Test public void aPlainDuckAndGainAreUnchanged() {
    SpeechOutputGate gate = speakingAndListening();
    assertEquals(
        List.of(SpeechOutputGate.Notice.DUCK_VOLUME),
        gate.focusChanged(SpeechAudioFocusPolicy.Event.LOSS_TRANSIENT_CAN_DUCK));
    assertEquals(
        List.of(SpeechOutputGate.Notice.RESTORE_VOLUME),
        gate.focusChanged(SpeechAudioFocusPolicy.Event.GAIN));
  }
}
