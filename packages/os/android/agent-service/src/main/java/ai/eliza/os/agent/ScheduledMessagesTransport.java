// spec/agent/host/launch.md, "A scheduled Messages read uses a private launch exchange and rechecks its live grant"
package ai.eliza.os.agent;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.math.BigInteger;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.GeneralSecurityException;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONTokener;

public final class ScheduledMessagesTransport implements AutoCloseable {
  public record Endpoint(int port, String token) {
    @Override public String toString() { return "ScheduledMessagesTransport.Endpoint(" + port + ")"; }
  }

  public record Window(long startAt, long endAt) {
    boolean valid() { return startAt >= 0 && endAt > startAt && endAt <= System.currentTimeMillis() && endAt - startAt <= 26 * 3_600_000L; }
    boolean contains(long date) { return date >= startAt && date < endAt; }
  }

  public enum Kind { SMS, MMS }
  public enum Direction { INCOMING, OUTGOING }
  public record Text(Kind kind, Direction direction, long date, String body) {}
  public sealed interface Result permits Read, Unavailable {}
  public record Read(List<Text> texts, boolean partial) implements Result {
    public Read { texts = List.copyOf(texts); }
  }
  public enum Unavailable implements Result { INSTANCE }

  @FunctionalInterface public interface Reader {
    CompletionStage<Result> read(Window window, BooleanSupplier current, CompletionStage<Void> canceled);
  }

  private static final int HANDSHAKE_MS = 1000;
  private static final int DEADLINE_MS = 10_000;
  private static final int MAX_REQUEST_BYTES = 512;
  private static final int MAX_REPLY_BYTES = 16_384;
  private static final int MAX_TEXTS = 50;
  private static final int MAX_BODY = 500;
  private static final String UNAVAILABLE = "{\"kind\":\"Unavailable\"}";

  private final ServerSocket server;
  private final Endpoint endpoint;
  private final Reader reader;
  private final BooleanSupplier launchCurrent;
  private final ExecutorService workers = Executors.newFixedThreadPool(2, ScheduledMessagesTransport::daemon);
  private final AtomicBoolean closed = new AtomicBoolean();
  private final AtomicReference<Exchange> active = new AtomicReference<>();

  public static ScheduledMessagesTransport open(BooleanSupplier launchCurrent, Reader reader) throws IOException {
    var listener = new ServerSocket(0, 1, InetAddress.getByAddress(new byte[] { 127, 0, 0, 1 }));
    return new ScheduledMessagesTransport(listener, launchCurrent, reader);
  }

  private ScheduledMessagesTransport(ServerSocket server, BooleanSupplier launchCurrent, Reader reader) {
    this.server = server;
    this.launchCurrent = launchCurrent;
    this.reader = reader;
    this.endpoint = new Endpoint(server.getLocalPort(), LaunchFrame.newToken());
    daemon(this::accept).start();
  }

  public Endpoint endpoint() { return endpoint; }

  private static Thread daemon(Runnable run) {
    var thread = new Thread(run, "eliza-scheduled-messages");
    thread.setDaemon(true);
    return thread;
  }

  private void accept() {
    while (!closed.get()) {
      try {
        var socket = server.accept();
        var exchange = new Exchange(socket);
        if (!active.compareAndSet(null, exchange)) {
          exchange.close();
          continue;
        }
        if (closed.get()) {
          exchange.close();
          return;
        }
        try {
          workers.execute(exchange::read);
        } catch (RejectedExecutionException stopped) {
          exchange.close();
        }
      } catch (IOException failure) {
        close();
      }
    }
  }

  @Override public void close() {
    if (!closed.compareAndSet(false, true)) return;
    try { server.close(); }
    catch (IOException ignored) {}
    Exchange exchange = active.get();
    if (exchange != null) exchange.close();
    workers.shutdownNow();
  }

  private record Challenge(int number, CompletableFuture<Boolean> answer) {}

  private final class Exchange {
    private final Socket socket;
    private final long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(DEADLINE_MS);
    private final CompletableFuture<Void> canceled = new CompletableFuture<>();
    private final AtomicBoolean ended = new AtomicBoolean();
    private final AtomicReference<Challenge> pending = new AtomicReference<>();
    private final Object checkLock = new Object();
    private boolean authorityLost;
    private String nativeProof;
    private int checkNumber;

    Exchange(Socket socket) { this.socket = socket; }

    private long remainingMs() { return TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime()); }

    private boolean live() {
      if (closed.get() || ended.get() || remainingMs() <= 0) return false;
      try { return launchCurrent.getAsBoolean(); }
      catch (RuntimeException refused) { return false; }
    }

    private void read() {
      try {
        socket.setSoTimeout(HANDSHAKE_MS);
        long handshakeDeadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(HANDSHAKE_MS);
        var input = new BufferedInputStream(socket.getInputStream());
        String challenge = LaunchFrame.newToken();
        send(new JSONObject().put("nonce", challenge).toString());
        var hello = readFrame(input, () -> System.nanoTime() < handshakeDeadline);
        var window = new Window(integer(hello.opt("startAt")), integer(hello.opt("endAt")));
        if (hello.length() != 4 || !(hello.opt("nonce") instanceof String nonce) || !nonce.matches("[a-f0-9]{32}")
            || !(hello.opt("proof") instanceof String proof) || !window.valid() || !live()) return;
        var requestProof = sign(endpoint.token(), "resident", challenge, nonce, window);
        if (!MessageDigest.isEqual(requestProof.getBytes(StandardCharsets.US_ASCII), proof.getBytes(StandardCharsets.UTF_8))) return;
        nativeProof = sign(endpoint.token(), "native", challenge, nonce, window);
        socket.setSoTimeout(0);
        workers.execute(() -> receiveChecks(input));
        if (!current()) {
          send(UNAVAILABLE);
          return;
        }
        var answer = new CompletableFuture<Result>();
        canceled.thenRun(() -> answer.complete(Unavailable.INSTANCE));
        reader.read(window, this::current, canceled.thenRunAsync(() -> {})).whenComplete((result, failure) -> {
          answer.complete(failure == null ? result : Unavailable.INSTANCE);
        });
        Result admitted = answer.get(Math.max(0, remainingMs()), TimeUnit.MILLISECONDS);
        String response = encode(admitted, window);
        synchronized (checkLock) {
          send(!UNAVAILABLE.equals(response) && current() && live() ? response : UNAVAILABLE);
        }
      } catch (InterruptedException interrupted) {
        Thread.currentThread().interrupt();
      } catch (Exception refused) {
        try { if (live()) send(UNAVAILABLE); }
        catch (IOException | RuntimeException ignored) {}
      } finally {
        close();
      }
    }

    private void receiveChecks(BufferedInputStream input) {
      try {
        while (live()) {
          var reply = readFrame(input, () -> remainingMs() > 0);
          var request = pending.get();
          if (reply.length() != 2 || request == null || integer(reply.opt("check")) != request.number() ||
              !(reply.opt("active") instanceof Boolean granted) || !request.answer().complete(granted)) return;
        }
      } catch (Exception refused) {
      } finally {
        close();
      }
    }

    private boolean current() {
      boolean accepted;
      synchronized (checkLock) {
        if (authorityLost || !live()) return false;
        var request = new Challenge(++checkNumber, new CompletableFuture<>());
        pending.set(request);
        try {
          var frame = new JSONObject().put("check", request.number());
          if (request.number() == 1) frame.put("proof", nativeProof);
          send(frame.toString());
          authorityLost = !request.answer().get(Math.min(HANDSHAKE_MS, Math.max(0, remainingMs())), TimeUnit.MILLISECONDS) || !live();
        } catch (InterruptedException interrupted) {
          Thread.currentThread().interrupt();
          authorityLost = true;
        } catch (Exception refused) {
          authorityLost = true;
        } finally {
          pending.compareAndSet(request, null);
        }
        accepted = !authorityLost;
      }
      if (!accepted) canceled.complete(null);
      return accepted;
    }

    private void send(String body) throws IOException {
      var output = socket.getOutputStream();
      output.write((body + "\n").getBytes(StandardCharsets.UTF_8));
      output.flush();
    }

    private void close() {
      if (!ended.compareAndSet(false, true)) return;
      active.compareAndSet(this, null);
      try { socket.close(); }
      catch (IOException ignored) {}
      var challenge = pending.getAndSet(null);
      if (challenge != null) challenge.answer().complete(false);
      canceled.complete(null);
    }
  }

  private static String sign(String secret, String side, String challenge, String nonce, Window window) throws GeneralSecurityException {
    var mac = Mac.getInstance("HmacSHA256");
    mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.US_ASCII), "HmacSHA256"));
    var request = "eliza:scheduled-messages:v1\n" + side + "\n" + challenge + "\n" + nonce + "\n" + window.startAt() + "\n" + window.endAt();
    return String.format(Locale.ROOT, "%064x", new BigInteger(1, mac.doFinal(request.getBytes(StandardCharsets.US_ASCII))));
  }

  private static long integer(Object field) {
    if (field instanceof Long value) return value;
    if (field instanceof Integer value) return value;
    return -1;
  }

  private static JSONObject readFrame(BufferedInputStream input, BooleanSupplier beforeDeadline) throws IOException, JSONException {
    var bytes = new ByteArrayOutputStream();
    for (int next = input.read(); next != '\n'; next = input.read()) {
      if (next <= 0 || bytes.size() == MAX_REQUEST_BYTES || !beforeDeadline.getAsBoolean())
        throw new IOException("Invalid scheduled Messages frame");
      bytes.write(next);
    }
    if (!beforeDeadline.getAsBoolean()) throw new IOException("Expired scheduled Messages frame");
    var text = StandardCharsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
      .onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(bytes.toByteArray()));
    var json = new JSONTokener(text.toString());
    if (json.nextValue() instanceof JSONObject frame && json.nextClean() == 0) return frame;
    throw new IOException("Invalid scheduled Messages frame");
  }

  private static String encode(Result result, Window window) throws JSONException {
    if (!(result instanceof Read read)) return UNAVAILABLE;
    var newestFirst = new ArrayList<Text>(read.texts());
    for (Text text : newestFirst) {
      if (text.kind() == null || text.direction() == null || !window.contains(text.date()) || text.body() == null || text.body().length() > MAX_BODY)
        return UNAVAILABLE;
    }
    newestFirst.sort(Comparator.comparingLong(Text::date).reversed());
    var texts = new JSONArray();
    int bytes = reply(new JSONArray(), false).length;
    for (Text text : newestFirst) {
      if (texts.length() == MAX_TEXTS) break;
      var encoded = new JSONObject().put("kind", text.kind().name()).put("direction", text.direction().name())
        .put("date", text.date()).put("body", text.body());
      int added = encoded.toString().getBytes(StandardCharsets.UTF_8).length + (texts.length() == 0 ? 0 : 1);
      if (bytes + added > MAX_REPLY_BYTES) break;
      texts.put(encoded);
      bytes += added;
    }
    var body = reply(texts, read.partial() || texts.length() < newestFirst.size());
    return body.length <= MAX_REPLY_BYTES ? new String(body, StandardCharsets.UTF_8) : UNAVAILABLE;
  }

  private static byte[] reply(JSONArray texts, boolean partial) throws JSONException {
    return new JSONObject().put("kind", "Read").put("texts", texts).put("partial", partial).toString().getBytes(StandardCharsets.UTF_8);
  }
}
