// spec/os/agentService/inference.md, "Story: Embed, speak and transcribe on my phone through my app alone"; spec/os/agentService/inference.md, "One pass runs at a time on its own context, nothing is freed under it, and a failed pass drops the context it used"
package ai.eliza.os.agent.inference;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONObject;

public final class InferenceHostReplay {
  private static final class Gate {
    final CountDownLatch entered = new CountDownLatch(1);
    final CountDownLatch release = new CountDownLatch(1);
    final CountDownLatch finished = new CountDownLatch(1);
    final AtomicBoolean fail = new AtomicBoolean(false);
  }

  private static final class NativeSpy implements InferenceNative {
    final AtomicLong nextHandle = new AtomicLong(1L);
    volatile long residentHandle;
    volatile long embeddingHandle;
    final AtomicReference<Gate> residentGate = new AtomicReference<>();
    final AtomicReference<Gate> embeddingGate = new AtomicReference<>();
    final AtomicReference<String> activeResidentPass = new AtomicReference<>("NoPass");
    final AtomicBoolean activeEmbeddingPass = new AtomicBoolean(false);
    final AtomicBoolean cancelSignalled = new AtomicBoolean(false);

    @Override public boolean available() { return true; }

    @Override public long openContext(String bundleDir) {
      long handle = nextHandle.getAndIncrement();
      residentHandle = handle;
      return handle;
    }

    @Override public void closeContext(long context) {
      if (residentHandle == context) residentHandle = 0L;
    }

    @Override public long openEmbedding(String modelFile) {
      long handle = nextHandle.getAndIncrement();
      embeddingHandle = handle;
      return handle;
    }

    @Override public void closeEmbedding(long session) {
      if (embeddingHandle == session) embeddingHandle = 0L;
    }

    @Override public float[] embed(long session, byte[] utf8, int pooling) {
      Gate gate = embeddingGate.get();
      activeEmbeddingPass.set(true);
      if (gate != null) {
        gate.entered.countDown();
        await(gate.release);
        if (gate.fail.get()) {
          activeEmbeddingPass.set(false);
          throw new RuntimeException("simulated embedding failure");
        }
      }
      activeEmbeddingPass.set(false);
      return new float[] { 0.6f, 0.8f };
    }

    @Override public boolean synthesisReady(String speechBundle) { return true; }
    @Override public boolean transcriptionReady(String speechBundle) { return true; }
    @Override public int sampleRate(long context) { return 24000; }

    @Override public float[] synthesize(long context, byte[] utf8) {
      Gate gate = residentGate.get();
      activeResidentPass.set("SpeechPass");
      if (gate != null) {
        gate.entered.countDown();
        await(gate.release);
        if (gate.fail.get()) {
          activeResidentPass.set("NoPass");
          cancelSignalled.set(false);
          throw new RuntimeException("simulated speech failure");
        }
      }
      activeResidentPass.set("NoPass");
      cancelSignalled.set(false);
      return new float[] { 0.25f, -0.5f };
    }

    @Override public String transcribe(long context, float[] pcm, int sampleRate) {
      return "ok";
    }

    @Override public void cancelSpeech(long context) {
      cancelSignalled.set(true);
    }

    @Override public boolean endOfTurnReady(long context) { return true; }

    @Override public float endOfTurn(long context, byte[] utf8) {
      Gate gate = residentGate.get();
      activeResidentPass.set("EndOfTurnPass");
      if (gate != null) {
        gate.entered.countDown();
        await(gate.release);
        if (gate.fail.get()) {
          activeResidentPass.set("NoPass");
          throw new RuntimeException("simulated end-of-turn failure");
        }
      }
      activeResidentPass.set("NoPass");
      return 0.8f;
    }

    private static void await(CountDownLatch latch) {
      try {
        if (!latch.await(5, TimeUnit.SECONDS)) throw new RuntimeException("timed out waiting for gate");
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        throw new RuntimeException(e);
      }
    }
  }

  private final File modelRoot;
  private final File modelFile;
  private final String modelDigest;
  private final String badDigest = "0".repeat(64);
  private NativeSpy spy;
  private InferenceHost host;

  private InferenceHostReplay() throws Exception {
    modelRoot = Files.createTempDirectory("eliza-inference-replay-").toFile();
    modelRoot.deleteOnExit();
    modelFile = new File(modelRoot, "embed.gguf");
    byte[] payload = "eliza-pinned-embedding".getBytes(StandardCharsets.UTF_8);
    try (FileOutputStream out = new FileOutputStream(modelFile)) {
      out.write(payload);
    }
    MessageDigest md = MessageDigest.getInstance("SHA-256");
    StringBuilder hex = new StringBuilder();
    for (byte b : md.digest(payload)) hex.append(String.format(Locale.ROOT, "%02x", b & 255));
    modelDigest = hex.toString();
    reset();
  }

  private void reset() {
    releaseActiveGate(spy != null ? spy.residentGate.getAndSet(null) : null);
    releaseActiveGate(spy != null ? spy.embeddingGate.getAndSet(null) : null);
    if (host != null) host.stop();
    spy = new NativeSpy();
    host = new InferenceHost("test", new File(modelRoot, "speech").getAbsolutePath(), modelRoot, spy, 0L, 1000, () -> 1_000L);
  }

  private static void releaseActiveGate(Gate gate) {
    if (gate == null) return;
    gate.release.countDown();
    try { gate.finished.await(5, TimeUnit.SECONDS); } catch (InterruptedException ignored) { Thread.currentThread().interrupt(); }
  }

  private String stateJson() {
    boolean resident = spy.residentHandle != 0L;
    boolean embedding = spy.embeddingHandle != 0L;
    String residentPass = spy.activeResidentPass.get();
    boolean embeddingPass = spy.activeEmbeddingPass.get();
    boolean cancelAsked = spy.cancelSignalled.get();
    return "{\"resident\":" + resident
        + ",\"embedding\":" + embedding
        + ",\"residentPass\":\"" + residentPass + "\""
        + ",\"embeddingPass\":" + embeddingPass
        + ",\"cancelAsked\":" + cancelAsked + "}";
  }

  private boolean apply(JSONObject event) throws Exception {
    String type = event.getString("type");
    return switch (type) {
      case "load" -> {
        if (!"NoPass".equals(spy.activeResidentPass.get())) yield false;
        JSONObject reply = new JSONObject(host.answer(InferencePolicy.Op.LOAD, new JSONObject().put("bundleDir", new File(modelRoot, "bundle").getAbsolutePath()), null));
        yield reply.optBoolean("ok", false);
      }
      case "releaseResident" -> {
        if (!"NoPass".equals(spy.activeResidentPass.get())) yield false;
        host.releaseResident();
        yield true;
      }
      case "releaseEmbedding" -> {
        if (spy.activeEmbeddingPass.get()) yield false;
        host.releaseEmbedding();
        yield true;
      }
      case "warmEmbedding" -> {
        if (spy.activeEmbeddingPass.get()) yield false;
        boolean verified = event.getBoolean("verified");
        JSONObject req = new JSONObject().put("file", modelFile.getAbsolutePath()).put("sha256", verified ? modelDigest : badDigest);
        JSONObject reply = new JSONObject(host.answer(InferencePolicy.Op.WARM_EMBEDDING, req, null));
        yield reply.optBoolean("ok", false);
      }
      case "startPass" -> startPass(event.getString("kind"));
      case "askCancel" -> {
        JSONObject reply = new JSONObject(host.answer(InferencePolicy.Op.CANCEL_SPEECH, new JSONObject(), null));
        yield reply.optBoolean("signalled", false);
      }
      case "finishPass" -> endPass(event.getString("kind"), false);
      case "failPass" -> endPass(event.getString("kind"), true);
      default -> throw new IllegalArgumentException("unknown event " + type);
    };
  }

  private boolean startPass(String kind) throws Exception {
    if ("NoPass".equals(kind)) return false;
    if ("EmbeddingPass".equals(kind)) {
      if (spy.activeEmbeddingPass.get()) return false;
      Gate gate = new Gate();
      spy.embeddingGate.set(gate);
      JSONObject req = new JSONObject()
          .put("file", modelFile.getAbsolutePath())
          .put("sha256", modelDigest)
          .put("dimensions", 2)
          .put("pooling", 1)
          .put("text", "hello");
      Thread worker = new Thread(() -> {
        try { host.answer(InferencePolicy.Op.EMBED, req, null); }
        finally { gate.finished.countDown(); }
      }, "replay-embed");
      worker.setDaemon(true);
      worker.start();
      if (!gate.entered.await(5, TimeUnit.SECONDS)) throw new IllegalStateException("embed pass did not enter");
      return true;
    }
    if (!"NoPass".equals(spy.activeResidentPass.get())) return false;
    if ("EndOfTurnPass".equals(kind)) {
      if (spy.residentHandle == 0L) return false;
      Gate gate = new Gate();
      spy.residentGate.set(gate);
      JSONObject req = new JSONObject().put("transcript", "Hello.");
      Thread worker = new Thread(() -> {
        try { host.answer(InferencePolicy.Op.END_OF_TURN, req, null); }
        finally { gate.finished.countDown(); }
      }, "replay-eot");
      worker.setDaemon(true);
      worker.start();
      if (!gate.entered.await(5, TimeUnit.SECONDS)) throw new IllegalStateException("endOfTurn pass did not enter");
      return true;
    }
    if ("SpeechPass".equals(kind)) {
      Gate gate = new Gate();
      spy.residentGate.set(gate);
      JSONObject req = new JSONObject().put("text", "speak");
      InferenceHost.SpeechRequest speech = new InferenceHost.SpeechRequest();
      Thread worker = new Thread(() -> {
        try { host.answer(InferencePolicy.Op.SYNTHESIZE, req, speech); }
        finally { gate.finished.countDown(); }
      }, "replay-speech");
      worker.setDaemon(true);
      worker.start();
      if (!gate.entered.await(5, TimeUnit.SECONDS)) throw new IllegalStateException("speech pass did not enter");
      return true;
    }
    return false;
  }

  private boolean endPass(String kind, boolean fail) throws Exception {
    if ("EmbeddingPass".equals(kind)) {
      if (!spy.activeEmbeddingPass.get()) return false;
      Gate gate = spy.embeddingGate.getAndSet(null);
      if (gate == null) return false;
      gate.fail.set(fail);
      gate.release.countDown();
      if (!gate.finished.await(5, TimeUnit.SECONDS)) throw new IllegalStateException("embed pass did not settle");
      return true;
    }
    if ("NoPass".equals(kind) || !kind.equals(spy.activeResidentPass.get())) return false;
    Gate gate = spy.residentGate.getAndSet(null);
    if (gate == null) return false;
    gate.fail.set(fail);
    gate.release.countDown();
    if (!gate.finished.await(5, TimeUnit.SECONDS)) throw new IllegalStateException("resident pass did not settle");
    return true;
  }

  private String answer(String line) throws Exception {
    JSONObject request = new JSONObject(line);
    if (!request.has("event")) {
      reset();
      return "{\"state\":" + stateJson() + "}";
    }
    boolean accepted = apply(request.getJSONObject("event"));
    return "{\"outcome\":\"" + (accepted ? "accepted" : "refused") + "\",\"state\":" + stateJson() + "}";
  }

  public static void main(String[] args) throws Exception {
    InferenceHostReplay replay = new InferenceHostReplay();
    BufferedReader input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    PrintStream output = new PrintStream(System.out, true, StandardCharsets.UTF_8);
    for (String line; (line = input.readLine()) != null;) {
      if (line.isBlank()) continue;
      try { output.println(replay.answer(line)); }
      catch (Exception failure) { output.println("{\"error\":" + JSONObject.quote(String.valueOf(failure)) + "}"); }
    }
  }
}
