// spec/os/voice/listener.md, "Story: Listen only while the indicator shows it"; spec/os/voice/cloudSpeech.md, "Story: Transcribe a recording or hear a reply with one cloud request"; spec/os/voice/cloudSpeech.md, "Story: Talk to the agent through the cloud speech relay"
package ai.eliza.voice;

import ai.eliza.sense.IndicatorLease;
import ai.eliza.sense.ListenerPolicy;
import ai.eliza.test.HostSuites;
import ai.eliza.voice.CloudSpeechPolicy.Direction;
import ai.eliza.voice.CloudSpeechPolicy.Event;
import org.json.JSONArray;
import org.json.JSONObject;

public final class VoiceBoundaryJourney {
  private static JSONArray batch() {
    var refused = CloudSpeechWire.refused(429, "{}", "4", 1000);
    var events = new Event[] {
      new Event.CredentialChanged(1),
      new Event.BatchRequested(1, Direction.TRANSCRIBE),
      new Event.BatchAnswered(1, refused),
      new Event.BatchAnswered(1, CloudSpeechPolicy.ANSWERED),
      new Event.BatchRequested(2, Direction.SYNTHESIZE),
      new Event.BatchAnswered(2, CloudSpeechPolicy.ANSWERED),
      new Event.BatchRequested(3, Direction.TRANSCRIBE),
      new Event.CredentialChanged(2),
      new Event.BatchAnswered(3, CloudSpeechPolicy.ANSWERED),
      new Event.BatchRequested(4, Direction.SYNTHESIZE),
      new Event.BatchCancelled(4),
      new Event.BatchAnswered(4, refused),
    };
    var notices = new JSONArray();
    var state = CloudSpeechPolicy.INITIAL;
    for (var event : events) {
      var step = CloudSpeechPolicy.step(state, event);
      state = step.state();
      for (var notice : step.out()) notices.put(new JSONObject(CloudSpeechPolicy.json(notice)));
    }
    return notices;
  }

  private static JSONArray listener() {
    var lease = new IndicatorLease();
    long boot = 1;
    long generation = lease.acquire(boot);
    var inputs = new ListenerPolicy.Inputs();
    inputs.consentVersion = ListenerPolicy.CONSENT_VERSION;
    inputs.enabled = inputs.recordAudioGranted = inputs.notificationsVisible = inputs.userForeground = inputs.userUnlocked = true;
    var reports = new JSONArray();
    boolean held = false;
    for (long now : new long[] {0, 2499, 2500, 2501}) {
      if (now == 0) lease.renew(generation, now, boot, true, false, false);
      if (now == 2501) lease.renew(generation, now, boot, true, true, true);
      var loss = lease.verdict(now, boot, IndicatorLease.requiresAttribution(held, 0, now));
      var observation = IndicatorLease.observe(held, inputs.indicatorPause, loss, true);
      inputs.indicatorLost |= observation.latches();
      inputs.indicatorPause = observation.pause();
      inputs.indicatorLeaseValid = loss == IndicatorLease.Loss.NONE;
      var state = ListenerPolicy.decide(inputs, now);
      held = ListenerPolicy.holdsMicrophone(state);
      reports.put(new JSONArray().put(loss.name()).put(state.name()).put(held).put(ListenerPolicy.processesAudio(state)));
    }
    return reports;
  }

  public static void main(String[] args) throws ReflectiveOperationException {
    System.out.println(switch (args[0]) {
      case "batch" -> batch();
      case "listener" -> listener();
      case "wire" -> HostSuites.run(CloudSpeechWireTest.class).size();
      default -> throw new IllegalArgumentException("Unknown voice journey");
    });
  }
}
