// spec/os/agentService/inference.md, "One pass runs at a time on its own context, nothing is freed under it, and a failed pass drops the context it used"
package ai.eliza.os.agent.inference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.util.Base64;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import org.json.JSONObject;
import org.junit.Test;

public final class InferenceHostTest {
  private static String sha256Hex(byte[] bytes) throws Exception {
    MessageDigest digest = MessageDigest.getInstance("SHA-256");
    StringBuilder hex = new StringBuilder();
    for (byte b : digest.digest(bytes)) hex.append(String.format(Locale.ROOT, "%02x", b & 255));
    return hex.toString();
  }

  private static String pcmBase64(float... samples) {
    ByteBuffer bytes = ByteBuffer.allocate(samples.length * 4).order(ByteOrder.LITTLE_ENDIAN);
    for (float sample : samples) bytes.putFloat(sample);
    return Base64.getEncoder().encodeToString(bytes.array());
  }

  @Test public void transcribeDoesNotWaitForConcurrentEmbeddingPassAndFailuresDropOnlyOwnContext() throws Exception {
    File root = Files.createTempDirectory("eliza-inference-host-").toFile();
    File model = new File(root, "bge-small.gguf");
    byte[] contents = "pinned-bge-model".getBytes(StandardCharsets.UTF_8);
    try (FileOutputStream out = new FileOutputStream(model)) {
      out.write(contents);
    }
    String digest = sha256Hex(contents);

    CountDownLatch embedEntered = new CountDownLatch(1);
    CountDownLatch releaseEmbed = new CountDownLatch(1);
    AtomicInteger contextCloses = new AtomicInteger();
    AtomicInteger embeddingCloses = new AtomicInteger();
    AtomicInteger failNextEmbed = new AtomicInteger();

    InferenceNative fakeEngine = new InferenceNative() {
      @Override public boolean available() { return true; }
      @Override public long openContext(String bundleDir) { return 101L; }
      @Override public void closeContext(long context) { contextCloses.incrementAndGet(); }
      @Override public long openEmbedding(String modelFile) { return 202L; }
      @Override public void closeEmbedding(long session) { embeddingCloses.incrementAndGet(); }
      @Override public float[] embed(long session, byte[] utf8, int pooling) {
        if (failNextEmbed.getAndSet(0) == 1) throw new IllegalStateException("embed boom");
        embedEntered.countDown();
        try {
          if (!releaseEmbed.await(5, TimeUnit.SECONDS)) throw new IllegalStateException("timed out waiting");
        } catch (InterruptedException interrupted) {
          Thread.currentThread().interrupt();
        }
        return new float[] {1f, 0f, 0f, 0f};
      }
      @Override public boolean synthesisReady(String speechBundle) { return true; }
      @Override public boolean transcriptionReady(String speechBundle) { return true; }
      @Override public float[] synthesize(long context, byte[] utf8) { return new float[] {0.5f}; }
      @Override public int sampleRate(long context) { return 16000; }
      @Override public String transcribe(long context, float[] pcm, int sampleRate) { return "hello voice"; }
      @Override public void cancelSpeech(long context) {}
      @Override public boolean endOfTurnReady(long context) { return false; }
      @Override public float endOfTurn(long context, byte[] utf8) { return 0f; }
    };

    AtomicLong now = new AtomicLong(1000L);
    InferenceHost host = new InferenceHost("test-socket", root.getAbsolutePath(), root, fakeEngine, 0L, 1000, now::get);
    ExecutorService pool = Executors.newFixedThreadPool(2);
    try {
      JSONObject embedReq = new JSONObject()
          .put("file", model.getAbsolutePath())
          .put("sha256", digest)
          .put("dimensions", 4)
          .put("pooling", 1)
          .put("text", "index my note");
      JSONObject asrReq = new JSONObject()
          .put("pcmBase64", pcmBase64(0.1f, -0.1f, 0.2f, -0.2f))
          .put("sampleRate", 16000);

      Future<String> embedFuture = pool.submit(() -> host.answer(InferencePolicy.Op.EMBED, embedReq, null));
      assertTrue("embed pass must start", embedEntered.await(3, TimeUnit.SECONDS));

      Future<String> asrFuture = pool.submit(() -> host.answer(InferencePolicy.Op.TRANSCRIBE, asrReq, new InferenceHost.SpeechRequest()));
      String asrJson = asrFuture.get(2, TimeUnit.SECONDS);
      JSONObject asrAnswer = new JSONObject(asrJson);
      assertTrue(asrAnswer.getBoolean("ok"));
      assertEquals("hello voice", asrAnswer.getString("text"));
      assertFalse("embedding pass should still be running when ASR finished", embedFuture.isDone());

      releaseEmbed.countDown();
      JSONObject embedAnswer = new JSONObject(embedFuture.get(2, TimeUnit.SECONDS));
      assertTrue(embedAnswer.getBoolean("ok"));
      assertEquals(4, embedAnswer.getJSONArray("embedding").length());

      failNextEmbed.set(1);
      JSONObject failedEmbed = new JSONObject(host.answer(InferencePolicy.Op.EMBED, embedReq, null));
      assertFalse(failedEmbed.getBoolean("ok"));
      assertEquals("UNAVAILABLE", failedEmbed.getString("code"));
      assertEquals(1, embeddingCloses.get());
      assertEquals(0, contextCloses.get());

      host.release("test");
      assertEquals(1, contextCloses.get());
    } finally {
      releaseEmbed.countDown();
      pool.shutdownNow();
      model.delete();
      root.delete();
    }
  }

  @Test public void piiPassRunsBesideSpeechAndFailureDropsOnlyPiiContext() throws Exception {
    File root = Files.createTempDirectory("eliza-inference-pii-host-").toFile();
    File detector = new File(root, "nym-pii.gguf");
    byte[] contents = "pinned-pii-detector".getBytes(StandardCharsets.UTF_8);
    try (FileOutputStream out = new FileOutputStream(detector)) {
      out.write(contents);
    }
    String digest = sha256Hex(contents);

    CountDownLatch piiEntered = new CountDownLatch(1);
    CountDownLatch releasePii = new CountDownLatch(1);
    AtomicInteger contextCloses = new AtomicInteger();
    AtomicInteger piiCloses = new AtomicInteger();
    AtomicInteger failNextPii = new AtomicInteger();
    AtomicInteger malformedNextPii = new AtomicInteger();
    float[] seenRouteThreshold = new float[] {-1f};

    InferenceNative fakeEngine = new InferenceNative() {
      @Override public boolean available() { return true; }
      @Override public long openContext(String bundleDir) { return 101L; }
      @Override public void closeContext(long context) { contextCloses.incrementAndGet(); }
      @Override public long openEmbedding(String modelFile) { return 202L; }
      @Override public void closeEmbedding(long session) {}
      @Override public float[] embed(long session, byte[] utf8, int pooling) { return new float[] {1f}; }
      @Override public boolean piiReady() { return true; }
      @Override public long openPii(String detectorFile, String routerFile) { return 303L; }
      @Override public void closePii(long session) { piiCloses.incrementAndGet(); }
      @Override public String scanPii(long session, byte[] utf8, float routeThreshold, float nerThreshold, boolean recallFirst) {
        seenRouteThreshold[0] = routeThreshold;
        if (failNextPii.getAndSet(0) == 1) throw new IllegalStateException("pii boom");
        if (malformedNextPii.getAndSet(0) == 1) return "{not-json";
        piiEntered.countDown();
        try {
          if (!releasePii.await(5, TimeUnit.SECONDS)) throw new IllegalStateException("timed out waiting");
        } catch (InterruptedException interrupted) {
          Thread.currentThread().interrupt();
        }
        return "{\"ok\":true,\"routed\":true,\"spans\":[{\"kind\":\"GIVEN_NAME\",\"value\":\"Alice\",\"startByte\":0,\"endByte\":5,\"score\":0.95}]}";
      }
      @Override public boolean synthesisReady(String speechBundle) { return true; }
      @Override public boolean transcriptionReady(String speechBundle) { return true; }
      @Override public float[] synthesize(long context, byte[] utf8) { return new float[] {0.5f}; }
      @Override public int sampleRate(long context) { return 16000; }
      @Override public String transcribe(long context, float[] pcm, int sampleRate) { return "hello pii"; }
      @Override public void cancelSpeech(long context) {}
      @Override public boolean endOfTurnReady(long context) { return false; }
      @Override public float endOfTurn(long context, byte[] utf8) { return 0f; }
    };

    File router = new File(root, "bert-router.gguf");
    byte[] routerContents = "pinned-pii-router".getBytes(StandardCharsets.UTF_8);
    try (FileOutputStream out = new FileOutputStream(router)) {
      out.write(routerContents);
    }
    String routerDigest = sha256Hex(routerContents);

    AtomicLong now = new AtomicLong(1000L);
    InferenceHost host = new InferenceHost("test-pii-socket", root.getAbsolutePath(), root, fakeEngine, 0L, 1000, now::get);
    ExecutorService pool = Executors.newFixedThreadPool(2);
    try {
      JSONObject piiReq = new JSONObject()
          .put("file", detector.getAbsolutePath())
          .put("sha256", digest)
          .put("text", "Alice")
          .put("nerThreshold", 0.35)
          .put("mode", "recall_first");
      JSONObject asrReq = new JSONObject()
          .put("pcmBase64", pcmBase64(0.1f, -0.1f))
          .put("sampleRate", 16000);

      Future<String> piiFuture = pool.submit(() -> host.answer(InferencePolicy.Op.SCAN_PII, piiReq, null));
      assertTrue("pii pass must start", piiEntered.await(3, TimeUnit.SECONDS));

      Future<String> asrFuture = pool.submit(() -> host.answer(InferencePolicy.Op.TRANSCRIBE, asrReq, new InferenceHost.SpeechRequest()));
      JSONObject asrAnswer = new JSONObject(asrFuture.get(2, TimeUnit.SECONDS));
      assertTrue(asrAnswer.getBoolean("ok"));
      assertEquals("hello pii", asrAnswer.getString("text"));
      assertFalse("pii pass should still be running when ASR finished", piiFuture.isDone());

      releasePii.countDown();
      JSONObject piiAnswer = new JSONObject(piiFuture.get(2, TimeUnit.SECONDS));
      assertTrue(piiAnswer.getBoolean("ok"));
      assertTrue(piiAnswer.getBoolean("routed"));
      assertEquals(1, piiAnswer.getJSONArray("spans").length());
      assertEquals(0.0f, seenRouteThreshold[0], 0.001f);

      JSONObject routerReq = new JSONObject()
          .put("file", detector.getAbsolutePath())
          .put("sha256", digest)
          .put("routerFile", router.getAbsolutePath())
          .put("routerSha256", routerDigest)
          .put("text", "Alice");
      JSONObject routerAnswer = new JSONObject(host.answer(InferencePolicy.Op.SCAN_PII, routerReq, null));
      assertTrue(routerAnswer.getBoolean("ok"));
      assertEquals(0.35f, seenRouteThreshold[0], 0.001f);

      malformedNextPii.set(1);
      JSONObject malformedPii = new JSONObject(host.answer(InferencePolicy.Op.SCAN_PII, piiReq, null));
      assertFalse(malformedPii.getBoolean("ok"));
      assertEquals("FAILED", malformedPii.getString("code"));
      int closesAfterMalformed = piiCloses.get();
      assertTrue(closesAfterMalformed >= 2);
      assertEquals(0, contextCloses.get());

      failNextPii.set(1);
      JSONObject failedPii = new JSONObject(host.answer(InferencePolicy.Op.SCAN_PII, piiReq, null));
      assertFalse(failedPii.getBoolean("ok"));
      assertEquals("UNAVAILABLE", failedPii.getString("code"));
      assertEquals(closesAfterMalformed + 1, piiCloses.get());
      assertEquals(0, contextCloses.get());

      JSONObject warmedAgain = new JSONObject(host.answer(InferencePolicy.Op.WARM_PII, piiReq, null));
      assertTrue(warmedAgain.getBoolean("ok"));
      int closesBeforeUnload = piiCloses.get();
      JSONObject unloadedPii = new JSONObject(host.answer(InferencePolicy.Op.UNLOAD_PII, new JSONObject(), null));
      assertTrue(unloadedPii.getBoolean("ok"));
      assertEquals(closesBeforeUnload + 1, piiCloses.get());
      assertEquals(0, contextCloses.get());

      JSONObject scannedAfterUnload = new JSONObject(host.answer(InferencePolicy.Op.SCAN_PII, piiReq, null));
      assertTrue(scannedAfterUnload.getBoolean("ok"));
      assertEquals(1, scannedAfterUnload.getJSONArray("spans").length());

      JSONObject batchReply = new JSONObject(host.answer(InferencePolicy.Op.SCAN_PII_BATCH,
          new JSONObject()
              .put("op", "scanPiiBatch")
              .put("file", detector.getAbsolutePath())
              .put("sha256", digest)
              .put("texts", new org.json.JSONArray().put("Alice").put("Bob")),
          null));
      assertTrue(batchReply.getBoolean("ok"));
      assertEquals(2, batchReply.getJSONArray("results").length());

      host.release("test");
      assertEquals(1, contextCloses.get());
    } finally {
      releasePii.countDown();
      pool.shutdownNow();
      router.delete();
      detector.delete();
      root.delete();
    }
  }

  @Test public void speechTextOfOnlyUnicodeSpacesIsBlank() {
    assertTrue(InferenceHost.blank("\u00a0\u2003\u202f"));
    assertTrue(InferenceHost.blank("\u3000"));
    assertTrue(InferenceHost.blank("  "));
    assertTrue(InferenceHost.blank("\u0007"));
    assertTrue(InferenceHost.blank("\uFEFF"));
    assertTrue(InferenceHost.blank("\u200B  "));
    assertFalse(InferenceHost.blank("hello"));
  }
}
