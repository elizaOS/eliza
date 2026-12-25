package ai.eliza.voice;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import java.util.List;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;
import org.json.JSONObject;
import org.junit.Test;

public final class BufferedStreamExchangeTest {
  private static JSONObject exchange(String... events) throws Exception {
    BufferedStreamExchange.Port port = new BufferedStreamExchange.Port() {
      @Override public BufferedStreamExchange.Handle open() { return () -> {}; }
      @Override public void request(JSONObject input, Consumer<String> sink,
          BufferedStreamExchange.Handle handle) {
        for (String event : events) sink.accept(event);
      }
    };
    return BufferedStreamExchange.exchange(port, new JSONObject(),
        new AtomicReference<>(), () -> {}, 5000);
  }

  @Test public void aResponseThenChunksThenCompleteIsTheAnswer() throws Exception {
    JSONObject answer = exchange(
        "{\"type\":\"response\",\"status\":200}",
        "{\"type\":\"chunk\",\"dataBase64\":\"b2s=\"}",
        "{\"type\":\"complete\"}");
    assertEquals(200, answer.getInt("status"));
    assertEquals("ok", answer.getString("body"));
  }

  @Test public void outOfOrderEventsAreRefusedNotFoldedIntoTheAnswer() {
    List<String[]> streams = List.of(
        // A chunk after complete would append to the finished body.
        new String[] {"{\"type\":\"response\",\"status\":200}",
            "{\"type\":\"chunk\",\"dataBase64\":\"b2s=\"}", "{\"type\":\"complete\"}",
            "{\"type\":\"chunk\",\"dataBase64\":\"bGF0ZQ==\"}"},
        // A second response would replace the status the body arrived under.
        new String[] {"{\"type\":\"response\",\"status\":502}",
            "{\"type\":\"chunk\",\"dataBase64\":\"ZXJy\"}",
            "{\"type\":\"response\",\"status\":200}", "{\"type\":\"complete\"}"},
        // A chunk before any response has no status to belong to.
        new String[] {"{\"type\":\"chunk\",\"dataBase64\":\"ZWFybHk=\"}",
            "{\"type\":\"response\",\"status\":200}", "{\"type\":\"complete\"}"},
        // A bare complete has no response whose answer it could finish.
        new String[] {"{\"type\":\"complete\"}"},
        // Complete is terminal.
        new String[] {"{\"type\":\"response\",\"status\":200}",
            "{\"type\":\"complete\"}", "{\"type\":\"complete\"}"});
    for (String[] stream : streams)
      assertThrows(IllegalStateException.class, () -> exchange(stream));
  }
}
