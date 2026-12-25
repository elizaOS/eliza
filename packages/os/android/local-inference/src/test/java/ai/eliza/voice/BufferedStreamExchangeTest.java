package ai.eliza.voice;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.fail;

import java.util.Base64;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;
import org.json.JSONObject;
import org.junit.Test;

public final class BufferedStreamExchangeTest {
  private static JSONObject exchange(String completeEvent) throws Exception {
    BufferedStreamExchange.Port port = new BufferedStreamExchange.Port() {
      @Override public BufferedStreamExchange.Handle open() { return () -> {}; }
      @Override public void request(JSONObject input, Consumer<String> events, BufferedStreamExchange.Handle handle) {
        events.accept("{\"type\":\"response\",\"status\":200}");
        events.accept("{\"type\":\"chunk\",\"dataBase64\":\"" + Base64.getEncoder().encodeToString("ok".getBytes(java.nio.charset.StandardCharsets.UTF_8)) + "\"}");
        events.accept(completeEvent);
      }
    };
    return BufferedStreamExchange.exchange(port, new JSONObject(), new AtomicReference<>(), () -> {}, 5000);
  }

  @Test public void aCompleteEventWithAnExplicitNullErrorCompletes() throws Exception {
    JSONObject answer = exchange("{\"type\":\"complete\",\"error\":null}");
    assertEquals(200, answer.getInt("status"));
    assertEquals("ok", answer.getString("body"));
  }

  @Test public void aCompleteEventNamingAnErrorStillInterrupts() throws Exception {
    try {
      exchange("{\"type\":\"complete\",\"error\":\"boom\"}");
      fail("a named error must interrupt the exchange");
    } catch (IllegalStateException expected) {
      assertEquals("Voice transport interrupted", expected.getMessage());
    }
  }
}
