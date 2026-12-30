package ai.eliza.os.agent;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public final class AgentSocketSseTest {
  @Test public void anEventStreamIsReadWhateverCaseItsMediaTypeUses() {
    assertTrue(AgentSocketClient.isEventStream("text/event-stream"));
    assertTrue(AgentSocketClient.isEventStream("Text/Event-Stream"));
    assertTrue(AgentSocketClient.isEventStream("TEXT/EVENT-STREAM; charset=utf-8"));
    assertTrue(AgentSocketClient.isEventStream(" text/event-stream "));
  }

  @Test public void aLongerOrDifferentMediaTypeIsNotAnEventStream() {
    assertFalse(AgentSocketClient.isEventStream("text/event-stream2"));
    assertFalse(AgentSocketClient.isEventStream("text/plain"));
    assertFalse(AgentSocketClient.isEventStream(""));
    assertFalse(AgentSocketClient.isEventStream(null));
  }
}
