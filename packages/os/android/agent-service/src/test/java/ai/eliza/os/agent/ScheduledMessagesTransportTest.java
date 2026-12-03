// spec/agent/host/launch.md, "A scheduled Messages read uses a private launch exchange and rechecks its live grant"
package ai.eliza.os.agent;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.HexFormat;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.json.JSONObject;
import org.junit.Test;

public final class ScheduledMessagesTransportTest {
  private static final long START = 1_700_000_000_000L;
  private static final long END = START + 3_600_000;
  private static final ScheduledMessagesTransport.Text SAMPLE = new ScheduledMessagesTransport.Text(
    ScheduledMessagesTransport.Kind.MMS, ScheduledMessagesTransport.Direction.OUTGOING, START, "Synthetic message");

  @Test public void thePrivateResidentExchangeReadsOnlyTheAdmittedWindow() throws Exception {
    var window = new CompletableFuture<ScheduledMessagesTransport.Window>();
    try (var transport = ScheduledMessagesTransport.open(() -> true, (requested, current, canceled) -> {
      window.complete(requested);
      return CompletableFuture.completedFuture(current.getAsBoolean()
        ? new ScheduledMessagesTransport.Read(List.of(SAMPLE), true)
        : ScheduledMessagesTransport.Unavailable.INSTANCE);
    }); var peer = new ResidentPeer(transport.endpoint().port())) {
      peer.request(transport.endpoint().token(), START, END);
      peer.confirm(1, true);
      peer.confirm(2, true);
      peer.confirm(3, true);
      var answer = peer.receive();
      assertEquals("Read", answer.getString("kind"));
      assertTrue(answer.getBoolean("partial"));
      var texts = answer.getJSONArray("texts");
      assertEquals(1, texts.length());
      var text = texts.getJSONObject(0);
      assertEquals(Set.of("kind", "direction", "date", "body"), keys(text));
      assertEquals(List.of("MMS", "OUTGOING", START, "Synthetic message"),
        List.of(text.getString("kind"), text.getString("direction"), text.getLong("date"), text.getString("body")));
      assertEquals(new ScheduledMessagesTransport.Window(START, END), window.get(3, TimeUnit.SECONDS));
    }
  }

  @Test public void aBusyNonLatinDayKeepsTheNewestTextsThatFitAndSaysItIsPartial() throws Exception {
    var day = new ArrayList<ScheduledMessagesTransport.Text>();
    for (int minute = 0; minute < 60; minute++) {
      day.add(new ScheduledMessagesTransport.Text(ScheduledMessagesTransport.Kind.SMS, ScheduledMessagesTransport.Direction.INCOMING,
        START + minute * 60_000L, "訊".repeat(500)));
    }
    try (var transport = ScheduledMessagesTransport.open(() -> true, (requested, current, canceled) ->
        CompletableFuture.completedFuture(new ScheduledMessagesTransport.Read(day, false)));
         var peer = new ResidentPeer(transport.endpoint().port())) {
      peer.request(transport.endpoint().token(), START, END);
      peer.confirm(1, true);
      peer.confirm(2, true);
      String line = peer.input.readLine();
      assertTrue(line.getBytes(StandardCharsets.UTF_8).length <= 16_384);
      var answer = new JSONObject(line);
      assertEquals("Read", answer.getString("kind"));
      assertTrue(answer.getBoolean("partial"));
      var texts = answer.getJSONArray("texts");
      assertTrue(texts.length() > 0 && texts.length() < 60);
      for (int index = 0; index < texts.length(); index++) {
        assertEquals(START + (59 - index) * 60_000L, texts.getJSONObject(index).getLong("date"));
      }
    }
  }

  @Test public void anotherLaunchBearerInvalidWindowOrDeniedGrantNeverCallsTheReader() throws Exception {
    var admittedReads = new AtomicInteger();
    ScheduledMessagesTransport.Reader reader = (window, current, canceled) -> {
      admittedReads.incrementAndGet();
      return CompletableFuture.completedFuture(ScheduledMessagesTransport.Unavailable.INSTANCE);
    };
    try (var launch = ScheduledMessagesTransport.open(() -> true, reader);
         var unrelated = ScheduledMessagesTransport.open(() -> true, reader)) {
      try (var peer = new ResidentPeer(launch.endpoint().port())) {
        peer.request(unrelated.endpoint().token(), START, END);
        assertNull(peer.input.readLine());
      }
      try (var peer = new ResidentPeer(launch.endpoint().port())) {
        peer.request(launch.endpoint().token(), END, START);
        assertNull(peer.input.readLine());
      }
      try (var peer = new ResidentPeer(launch.endpoint().port())) {
        peer.request(launch.endpoint().token(), START, END);
        peer.confirm(1, false);
        assertEquals("Unavailable", peer.receive().getString("kind"));
      }
      assertEquals(0, admittedReads.get());
    }
  }

  @Test public void revokedGrantDoesNotDeliverRowsReturnedDuringTheRead() throws Exception {
    var readEntered = new CompletableFuture<Void>();
    var buffer = new CompletableFuture<ScheduledMessagesTransport.Result>();
    var cancellation = new CompletableFuture<Void>();
    try (var transport = ScheduledMessagesTransport.open(() -> true, (window, current, canceled) -> {
      readEntered.complete(null);
      canceled.thenRun(() -> cancellation.complete(null));
      return buffer;
    }); var peer = new ResidentPeer(transport.endpoint().port())) {
      peer.request(transport.endpoint().token(), START, END);
      peer.confirm(1, true);
      readEntered.get(3, TimeUnit.SECONDS);
      buffer.complete(new ScheduledMessagesTransport.Read(List.of(SAMPLE), false));
      peer.confirm(2, false);
      assertEquals(Set.of("kind"), keys(peer.receive()));
      cancellation.get(3, TimeUnit.SECONDS);
    }
  }

  @Test public void concurrentNativeChecksCannotReopenARefusedGrant() throws Exception {
    var receipt = new CompletableFuture<List<Boolean>>();
    try (var transport = ScheduledMessagesTransport.open(() -> true, (window, current, canceled) -> {
      var binder = CompletableFuture.supplyAsync(current::getAsBoolean);
      var provider = CompletableFuture.supplyAsync(current::getAsBoolean);
      return binder.thenCombine(provider, (first, second) -> {
        receipt.complete(List.of(first, second));
        return new ScheduledMessagesTransport.Read(List.of(SAMPLE), false);
      });
    }); var peer = new ResidentPeer(transport.endpoint().port())) {
      peer.request(transport.endpoint().token(), START, END);
      peer.confirm(1, true);
      peer.confirm(2, false);
      var result = peer.receive();
      assertEquals("Unavailable", result.getString("kind"));
      assertFalse(result.has("texts"));
      assertEquals(List.of(false, false), receipt.get(3, TimeUnit.SECONDS));
    }
  }

  @Test public void losingLaunchOrPeerCancelsTheResidentRead() throws Exception {
    for (boolean retireLaunch : List.of(true, false)) {
      var launchLive = new AtomicBoolean(true);
      var readEntered = new CompletableFuture<Void>();
      var cancellation = new CompletableFuture<Void>();
      var buffer = new CompletableFuture<ScheduledMessagesTransport.Result>();
      try (var transport = ScheduledMessagesTransport.open(launchLive::get, (window, current, canceled) -> {
        readEntered.complete(null);
        canceled.thenRun(() -> cancellation.complete(null));
        return buffer;
      }); var peer = new ResidentPeer(transport.endpoint().port())) {
        peer.request(transport.endpoint().token(), START, END);
        peer.confirm(1, true);
        readEntered.get(3, TimeUnit.SECONDS);
        if (retireLaunch) {
          launchLive.set(false);
          transport.close();
          assertNull(peer.input.readLine());
        } else {
          peer.close();
        }
        cancellation.get(3, TimeUnit.SECONDS);
        assertFalse(buffer.isDone());
      }
    }
  }

  private static Set<String> keys(JSONObject frame) {
    var keys = new HashSet<String>();
    frame.keys().forEachRemaining(keys::add);
    return keys;
  }

  private static final class ResidentPeer implements AutoCloseable {
    private final Socket socket;
    final BufferedReader input;
    private String nativeProof;

    ResidentPeer(int port) throws IOException {
      socket = new Socket("127.0.0.1", port);
      socket.setSoTimeout(3000);
      input = new BufferedReader(new InputStreamReader(socket.getInputStream(), StandardCharsets.UTF_8));
    }

    void request(String token, long start, long end) throws Exception {
      var challenge = receive();
      assertEquals(Set.of("nonce"), keys(challenge));
      String challengeNonce = challenge.getString("nonce");
      var bytes = new byte[16];
      new SecureRandom().nextBytes(bytes);
      String nonce = HexFormat.of().formatHex(bytes);
      nativeProof = sign(token, "native", challengeNonce, nonce, start, end);
      write(new JSONObject().put("nonce", nonce).put("proof", sign(token, "resident", challengeNonce, nonce, start, end))
        .put("startAt", start).put("endAt", end));
    }

    void confirm(int check, boolean active) throws Exception {
      var challenge = receive();
      if (check == 1) {
        assertEquals(Set.of("check", "proof"), keys(challenge));
        assertTrue(nativeProof.equals(challenge.getString("proof")));
      } else {
        assertEquals(Set.of("check"), keys(challenge));
      }
      assertEquals(check, challenge.getInt("check"));
      write(new JSONObject().put("check", check).put("active", active));
    }

    JSONObject receive() throws Exception {
      return new JSONObject(input.readLine());
    }

    private void write(JSONObject frame) throws IOException {
      socket.getOutputStream().write((frame.toString() + "\n").getBytes(StandardCharsets.UTF_8));
    }

    private static String sign(String key, String side, String challenge, String nonce, long start, long end) throws Exception {
      var mac = Mac.getInstance("HmacSHA256");
      mac.init(new SecretKeySpec(key.getBytes(StandardCharsets.US_ASCII), "HmacSHA256"));
      return HexFormat.of().formatHex(mac.doFinal(
        String.join("\n", "eliza:scheduled-messages:v1", side, challenge, nonce, Long.toString(start), Long.toString(end))
          .getBytes(StandardCharsets.US_ASCII)));
    }

    @Override public void close() throws IOException {
      socket.close();
    }
  }
}
