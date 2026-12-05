// spec/os/voice/liveCapture.md, "Only a speech segment and its short pre-roll leave the capture, and nothing is stored"; spec/os/voice/liveCapture.md, "A routed capture sends its segments only to the owner's agent, in order and bounded, and a stop cuts them off"; spec/os/voice/liveCapture.md, "An availability probe keeps at most one idle detector, which the next capture takes"; spec/os/voice/liveCapture.md, "Over a playing reply, sustained voice asks the owner's agent for the words heard so far, and only those words are reported"
package ai.eliza.voice;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public final class LiveCaptureTest {
  private static List<LiveVadGate.Edge> run(LiveVadGate gate, float... probabilities) {
    List<LiveVadGate.Edge> edges = new ArrayList<>();
    for (float probability : probabilities) edges.add(gate.accept(probability));
    return edges;
  }

  @Test public void aSegmentOpensAfterItsRunAndClosesAfterItsHangover() {
    LiveVadGate gate = new LiveVadGate(2, 3);
    List<LiveVadGate.Edge> edges = run(gate, 0.6f, 0.2f, 0.6f, 0.6f, 0.4f, 0.1f, 0.1f, 0.1f, Float.NaN);
    assertEquals(List.of(
        LiveVadGate.Edge.NONE, LiveVadGate.Edge.NONE, LiveVadGate.Edge.NONE, LiveVadGate.Edge.SPEECH_START,
        LiveVadGate.Edge.NONE, LiveVadGate.Edge.NONE, LiveVadGate.Edge.NONE, LiveVadGate.Edge.SPEECH_END,
        LiveVadGate.Edge.NONE), edges);
    assertFalse(gate.speaking());
  }

  private static List<Integer> asks(String windows) {
    SoFarClock clock = SoFarClock.first(LiveCaptureOptions.of(true, null, null, true, null).bargeInWindows);
    List<Integer> asked = new ArrayList<>();
    for (int i = 0; i < windows.length(); i++) {
      SoFarClock.Step step = clock.window(windows.charAt(i) != '_', windows.charAt(i) == 'v', () -> true);
      if (step.ask()) asked.add(i);
      clock = step.taken();
    }
    return asked;
  }

  @Test public void aCoughNeverAsksAndSustainedSpeechAsksEveryTwelveVoicedWindowsWithinItsBucket() {
    assertEquals(List.of(), asks("vvvvv______vvvvvvvv_"));
    assertEquals(List.of(8, 25), asks("vvvvvvvvv" + "vvq".repeat(8)));
    assertEquals(List.of(8, 20, 32, 44, 56), asks("v".repeat(100)));
    assertEquals(List.of(8, 20, 32, 44, 56, 109, 149), asks("v".repeat(100) + "_" + "v".repeat(60)));
  }

  @Test public void aCaptureAsksForTheWordsSoFarOnlyOverAPlayingReplyAndTheHostHearsThem() throws Exception {
    List<JSONObject> posted = Collections.synchronizedList(new ArrayList<>());
    LiveSegmentPipe.Transport agent = new LiveSegmentPipe.Transport() {
      @Override public void check() {}
      @Override public JSONObject post(JSONObject body) throws Exception {
        posted.add(body);
        JSONObject reply = new JSONObject().put("ok", true);
        if (body.optBoolean("close")) reply.put("closed", true);
        if (body.optBoolean("soFar")) reply.put("soFar", new JSONObject().put("turnId", "turn-1").put("text", "wait what").put("heardMs", 704).put("levelDbfs", -27.5));
        return new JSONObject().put("status", 200).put("body", reply.toString());
      }
    };
    AtomicReference<LiveCaptureController.Sink> capture = new AtomicReference<>();
    AtomicReference<LiveCaptureController.Pipe> route = new AtomicReference<>();
    List<String> heard = Collections.synchronizedList(new ArrayList<>());
    CountDownLatch started = new CountDownLatch(1), answered = new CountDownLatch(1);
    AtomicBoolean playing = new AtomicBoolean();
    LiveCaptureController controller = new LiveCaptureController(new LiveCaptureController.Host() {
      @Override public boolean open(long epoch) { return true; }
      @Override public LiveCaptureController.Capture capture(String id, LiveCaptureController.Sink sink, LiveCaptureOptions options) {
        capture.set(sink);
        return new LiveCaptureController.Capture() {
          @Override public String captureId() { return id; }
          @Override public boolean echoCancelled() { return true; }
          @Override public void start() {}
          @Override public long stopAndWait() { return 0; }
          @Override public void cancelPending() {}
          @Override public void requestStop() {}
          @Override public void interrupt(String reason) {}
        };
      }
      @Override public void frames(String id, JSONArray frames, JSONArray vad, float peak) {}
      @Override public void ended(String id, String error) {}
      @Override public boolean replying(String id) { return playing.get(); }
      @Override public void heardSoFar(String id, JSONObject value) {
        heard.add(id + " " + value.optString("turnId") + " " + value.optString("text") + " " + value.optLong("heardMs") + " " + value.optDouble("levelDbfs"));
        answered.countDown();
      }
    });
    try {
      String id = "00000000-0000-4000-8000-000000000007";
      controller.start(controller.reserve(id, 1L), LiveCaptureOptions.of(true, null, null, true, 288), (sink, captureId, room) -> {
        LiveSegmentPipe pipe = new LiveSegmentPipe(agent, sink, captureId, room);
        route.set(pipe);
        return pipe;
      }, null, false, new LiveCaptureController.Started() {
        @Override public void started(String captureId, int sampleRate, boolean echoCancelled, boolean piped) { started.countDown(); }
        @Override public void refused(String message, String code) {}
      });
      assertTrue(started.await(2, TimeUnit.SECONDS));
      assertTrue(route.get().ready().get(5, TimeUnit.SECONDS));
      LiveCaptureController.Sink sink = capture.get();
      assertFalse(sink.canHearSoFar(id));
      playing.set(true);
      assertTrue(sink.canHearSoFar(id));
      sink.frames(id, frames(2, 1_000), new JSONArray().put(new JSONObject().put("type", "speech-start").put("timestampMs", 1_000)), 0.5f);
      assertTrue(sink.hearSoFar(id));
      assertTrue(answered.await(5, TimeUnit.SECONDS));
      assertEquals(List.of(id + " turn-1 wait what 704 -27.5"), heard);
      CountDownLatch stopped = new CountDownLatch(1);
      controller.stop(id, false, 2_000, (captureId, durationMs, closed) -> stopped.countDown());
      assertTrue(stopped.await(5, TimeUnit.SECONDS));
      List<String> shapes = new ArrayList<>();
      synchronized (posted) { for (JSONObject body : posted) shapes.add(body.has("frames") ? body.getJSONArray("frames").length() + (body.optBoolean("soFar") ? " soFar" : "") : "close"); }
      String askAfterItsFrames = String.join(",", shapes).replace("2,0 soFar", "2 soFar");
      assertEquals("0,2 soFar,close", askAfterItsFrames);
    } finally {
      controller.shutdown();
    }
  }

  @Test public void theCaptureLoopAsksOnlyOverAPlayingReplyAfterItsFramesAndNeverWhileAnAskWaits() throws Exception {
    int total = 160;
    AtomicInteger window = new AtomicInteger(-1), answeredAt = new AtomicInteger(-1), asked = new AtomicInteger();
    CountDownLatch drained = new CountDownLatch(1), released = new CountDownLatch(1), ended = new CountDownLatch(1);
    List<String> log = Collections.synchronizedList(new ArrayList<>());
    LiveVoiceCapture.Source source = new LiveVoiceCapture.Source() {
      @Override public int read(short[] buffer, int offset, int length) {
        if (window.get() + 1 < total) { window.incrementAndGet(); return length; }
        drained.countDown();
        try { released.await(); } catch (InterruptedException stopped) { Thread.currentThread().interrupt(); }
        return 0;
      }
      @Override public long captureTimeNs(long frame) { return VoiceLatencyTrials.UNSET; }
      @Override public String clock() { return "scripted"; }
      @Override public void requestStop() { released.countDown(); }
      @Override public void close() {}
    };
    LiveVoiceCapture.Detector detector = new LiveVoiceCapture.Detector() {
      @Override public float[] process(float[] samples) { int at = window.get(); return new float[] {at < 20 || at >= 40 ? 0.9f : 0f}; }
      @Override public void reset() {}
      @Override public void close() {}
    };
    LiveCaptureController.Sink sink = new LiveCaptureController.Sink() {
      @Override public void frames(String id, JSONArray frames, JSONArray vad, float peak) { log.add("frames@" + window.get()); }
      @Override public void ended(String id, String error) { log.add("ended " + error); ended.countDown(); }
      @Override public boolean canHearSoFar(String id) { return window.get() >= 40 && window.get() >= answeredAt.get(); }
      @Override public boolean hearSoFar(String id) {
        boolean accepted = asked.incrementAndGet() != 3;
        log.add((accepted ? "ask@" : "refused@") + window.get());
        if (accepted) answeredAt.set(window.get() + 20);
        return accepted;
      }
    };
    LiveVoiceCapture capture = new LiveVoiceCapture(null, "00000000-0000-4000-8000-000000000008", sink, LiveVoiceCapture.DICTATION,
        () -> source, () -> detector, LiveCaptureOptions.of(true, null, null, true, 288), new LocalMicrophoneLease.Slot());
    capture.start();
    assertTrue(drained.await(5, TimeUnit.SECONDS));
    capture.stopAndWait();
    assertTrue(ended.await(5, TimeUnit.SECONDS));
    List<String> events = new ArrayList<>(log);
    List<String> asks = new ArrayList<>(), unflushed = new ArrayList<>();
    long waitingFlushes = 0;
    for (int i = 0; i < events.size(); i++) {
      String event = events.get(i);
      if (event.startsWith("ask@") || event.startsWith("refused@")) {
        asks.add(event);
        String at = event.substring(event.indexOf('@'));
        if (!events.get(i - 1).equals("frames" + at)) unflushed.add(event);
      }
      if (event.startsWith("frames@")) {
        int at = Integer.parseInt(event.substring(7));
        if (at > 49 && at < 69) waitingFlushes++;
      }
    }
    assertEquals(List.of("ask@49", "ask@69", "refused@89", "ask@90", "ask@110", "ask@130", "ask@150"), asks);
    assertEquals(List.of(), unflushed);
    assertEquals(6, waitingFlushes);
    assertEquals("ended null", events.get(events.size() - 1));
  }

  @Test(expected = IllegalArgumentException.class) public void aStartRunLongerThanThePrerollIsRefused() {
    new LiveVadGate(LiveVadGate.PREROLL_WINDOWS + 1, 16);
  }

  private static final class Agent implements LiveSegmentPipe.Transport {
    final List<JSONObject> posted = new ArrayList<>();
    @Override public void check() {}
    @Override public synchronized JSONObject post(JSONObject body) throws Exception {
      posted.add(body);
      JSONObject reply = body.optBoolean("close") ? new JSONObject().put("closed", true) : new JSONObject();
      return new JSONObject().put("status", 200).put("body", reply.toString());
    }
  }

  private static JSONArray frames(int count, long at) throws Exception {
    JSONArray frames = new JSONArray();
    for (int i = 0; i < count; i++) frames.put(new JSONObject().put("pcm16", "AA==").put("timestamp", at + i));
    return frames;
  }

  @Test public void aRoutedCaptureSendsInOrderUntilItsCutoffAndRefusesOverload() throws Exception {
    Agent agent = new Agent();
    List<String> failures = new ArrayList<>();
    LiveSegmentPipe pipe = new LiveSegmentPipe(agent, new LiveCaptureController.Pipe.Sink() {
      @Override public void result(JSONObject value) {}
      @Override public void failed(String code) { failures.add(code); }
    }, "00000000-0000-4000-8000-000000000001", "room-1");
    assertTrue(pipe.start(Executors.newSingleThreadExecutor()));
    assertTrue(pipe.ready().get(5, TimeUnit.SECONDS));
    assertTrue(pipe.offer(frames(2, 1_000), new JSONArray().put(new JSONObject().put("type", "speech-start").put("timestampMs", 1_000))));
    pipe.cutoff(1_500);
    assertTrue(pipe.offer(frames(2, 2_000), new JSONArray()));
    assertTrue(pipe.close(false, 1_500).get(5, TimeUnit.SECONDS));
    List<Integer> sent = new ArrayList<>();
    for (JSONObject body : agent.posted) if (body.has("frames")) sent.add(body.getJSONArray("frames").length());
    assertEquals(List.of(0, 2), sent);
    assertTrue(agent.posted.get(agent.posted.size() - 1).optBoolean("close"));
    assertEquals(List.of(), failures);

    LiveSegmentPipe overloaded = new LiveSegmentPipe(new Agent(), new LiveCaptureController.Pipe.Sink() {
      @Override public void result(JSONObject value) {}
      @Override public void failed(String code) { failures.add(code); }
    }, "00000000-0000-4000-8000-000000000002", null);
    assertFalse(overloaded.offer(frames(LiveSegmentPipe.MAX_QUEUED_FRAMES + 1, 0), new JSONArray()));
    assertEquals(List.of("BACKPRESSURE"), failures);
  }

  @Test public void aRoutedCaptureListensWhileTheAgentSessionWarmsAndSendsWhatItHeardOnceReady() throws Exception {
    routedCaptureWhileWarming(false);
  }

  @Test public void aStopThatKeepsTheTailWhileTheAgentSessionWarmsStillSendsWhatItHeard() throws Exception {
    routedCaptureWhileWarming(true);
  }

  private static void routedCaptureWhileWarming(boolean stopBeforeReady) throws Exception {
    CountDownLatch warming = new CountDownLatch(1), warmed = new CountDownLatch(1), started = new CountDownLatch(1), stopped = new CountDownLatch(1);
    List<JSONObject> posted = Collections.synchronizedList(new ArrayList<>());
    LiveSegmentPipe.Transport agent = new LiveSegmentPipe.Transport() {
      @Override public void check() {}
      @Override public JSONObject post(JSONObject body) throws Exception {
        if (posted.isEmpty()) {
          warming.countDown();
          if (!warmed.await(5, TimeUnit.SECONDS)) throw new IllegalStateException("never warmed");
        }
        posted.add(body);
        JSONObject reply = body.optBoolean("close") ? new JSONObject().put("closed", true) : new JSONObject();
        return new JSONObject().put("status", 200).put("body", reply.toString());
      }
    };
    AtomicReference<LiveCaptureController.Sink> capture = new AtomicReference<>();
    AtomicReference<LiveCaptureController.Pipe> route = new AtomicReference<>();
    List<String> transcripts = Collections.synchronizedList(new ArrayList<>());
    LiveCaptureController controller = new LiveCaptureController(new LiveCaptureController.Host() {
      @Override public boolean open(long epoch) { return true; }
      @Override public LiveCaptureController.Capture capture(String id, LiveCaptureController.Sink sink, LiveCaptureOptions options) {
        capture.set(sink);
        return new LiveCaptureController.Capture() {
          @Override public String captureId() { return id; }
          @Override public boolean echoCancelled() { return true; }
          @Override public void start() {}
          @Override public long stopAndWait() { return 0; }
          @Override public void cancelPending() {}
          @Override public void requestStop() {}
          @Override public void interrupt(String reason) {}
        };
      }
      @Override public void frames(String id, JSONArray frames, JSONArray vad, float peak) {}
      @Override public void ended(String id, String error) {}
      @Override public void transcript(String id, JSONObject value, String error) { if (error != null) transcripts.add(error); }
    });
    try {
      String id = "00000000-0000-4000-8000-000000000003";
      List<String> refusals = new ArrayList<>();
      AtomicReference<Boolean> serverClosed = new AtomicReference<>();
      controller.start(controller.reserve(id, 1L), true, (sink, captureId, room) -> {
        LiveSegmentPipe pipe = new LiveSegmentPipe(agent, sink, captureId, room);
        route.set(pipe);
        return pipe;
      }, "room-1", false, new LiveCaptureController.Started() {
        @Override public void started(String captureId, int sampleRate, boolean echoCancelled, boolean piped) { started.countDown(); }
        @Override public void refused(String message, String code) { refusals.add(message); }
      });
      assertTrue(started.await(2, TimeUnit.SECONDS));
      assertTrue(warming.await(2, TimeUnit.SECONDS));
      capture.get().frames(id, frames(2, 1_000), new JSONArray().put(new JSONObject().put("type", "speech-start").put("timestampMs", 1_000)), 0.5f);
      LiveCaptureController.Stopped done = (captureId, durationMs, closed) -> { serverClosed.set(closed); stopped.countDown(); };
      if (stopBeforeReady) {
        controller.stop(id, false, 2_000, done);
        assertFalse(route.get().ready().isDone());
        warmed.countDown();
      } else {
        warmed.countDown();
        assertTrue(route.get().ready().get(5, TimeUnit.SECONDS));
        controller.stop(id, false, 2_000, done);
      }
      assertTrue(stopped.await(5, TimeUnit.SECONDS));
      List<Integer> sent = new ArrayList<>();
      for (JSONObject body : posted) if (body.has("frames")) sent.add(body.getJSONArray("frames").length());
      assertEquals(List.of(0, 2), sent);
      assertTrue(posted.get(posted.size() - 1).optBoolean("close"));
      assertTrue(serverClosed.get());
      assertEquals(List.of(), refusals);
      assertEquals(List.of(), transcripts);
    } finally {
      controller.shutdown();
    }
  }

  private static LiveCaptureController.Pipe.Sink failures(List<String> codes) {
    return new LiveCaptureController.Pipe.Sink() {
      @Override public void result(JSONObject value) {}
      @Override public void failed(String code) { codes.add(code); }
    };
  }

  private static List<Integer> sentFrames(List<JSONObject> posted) throws Exception {
    List<Integer> sent = new ArrayList<>();
    synchronized (posted) { for (JSONObject body : posted) if (body.has("frames")) sent.add(body.getJSONArray("frames").length()); }
    return sent;
  }

  @Test public void aStopThatKeepsTheTailBeforeDrainingStartsWarmsTheSessionBeforeSendingIt() throws Exception {
    Agent agent = new Agent();
    List<String> codes = Collections.synchronizedList(new ArrayList<>());
    LiveSegmentPipe pipe = new LiveSegmentPipe(agent, failures(codes), "00000000-0000-4000-8000-000000000004", "room-1");
    assertTrue(pipe.offer(frames(2, 1_000), new JSONArray().put(new JSONObject().put("type", "speech-start").put("timestampMs", 1_000))));
    pipe.close(false, 2_000);
    assertTrue(pipe.start(Executors.newSingleThreadExecutor()));
    assertTrue(pipe.close(false, 2_000).get(5, TimeUnit.SECONDS));
    assertTrue(pipe.ready().get(5, TimeUnit.SECONDS));
    assertEquals(List.of(0, 2), sentFrames(agent.posted));
    assertTrue(agent.posted.get(agent.posted.size() - 1).optBoolean("close"));
    assertEquals(List.of(), codes);
  }

  @Test public void aSessionReadyAtTheWarmupDeadlineIsNotTornDown() throws Exception {
    Agent agent = new Agent();
    List<String> codes = Collections.synchronizedList(new ArrayList<>());
    LiveSegmentPipe pipe = new LiveSegmentPipe(agent, failures(codes), "00000000-0000-4000-8000-000000000005", null);
    // The deadline fires on the drain thread the moment the session becomes ready.
    pipe.ready().thenRun(pipe::expire);
    assertTrue(pipe.start(Executors.newSingleThreadExecutor()));
    assertTrue(pipe.ready().get(5, TimeUnit.SECONDS));
    pipe.expire();
    assertTrue(pipe.offer(frames(2, 1_000), new JSONArray()));
    assertTrue(pipe.close(false, 2_000).get(5, TimeUnit.SECONDS));
    assertEquals(List.of(0, 2), sentFrames(agent.posted));
    assertEquals(List.of(), codes);
  }

  @Test public void aWarmupDeadlineThatPassesBeforeTheSessionIsReadyFailsOnceAndSendsNoAudio() throws Exception {
    List<JSONObject> posted = Collections.synchronizedList(new ArrayList<>());
    List<String> codes = Collections.synchronizedList(new ArrayList<>());
    AtomicReference<LiveSegmentPipe> self = new AtomicReference<>();
    LiveSegmentPipe pipe = new LiveSegmentPipe(new LiveSegmentPipe.Transport() {
      // The deadline passes after the warm reply but before the session is marked ready.
      @Override public void check() { if (posted.size() == 1) self.get().expire(); }
      @Override public JSONObject post(JSONObject body) throws Exception {
        posted.add(body);
        JSONObject reply = body.optBoolean("close") ? new JSONObject().put("closed", true) : new JSONObject();
        return new JSONObject().put("status", 200).put("body", reply.toString());
      }
    }, failures(codes), "00000000-0000-4000-8000-000000000006", null);
    self.set(pipe);
    assertTrue(pipe.offer(frames(2, 1_000), new JSONArray()));
    assertTrue(pipe.start(Executors.newSingleThreadExecutor()));
    assertFalse(pipe.ready().get(5, TimeUnit.SECONDS));
    pipe.close(false, 2_000).get(5, TimeUnit.SECONDS);
    pipe.expire();
    assertEquals(List.of(0), sentFrames(posted));
    assertEquals(List.of("TRANSPORT"), codes);
  }

  @Test public void aRoutedCaptureWhoseSessionIsNotReadyByTheDeadlineEndsOnceAsTransport() throws Exception {
    CountDownLatch cancelled = new CountDownLatch(1), reported = new CountDownLatch(1);
    List<String> codes = Collections.synchronizedList(new ArrayList<>());
    AtomicReference<LiveCaptureController.Pipe> route = new AtomicReference<>();
    LiveSegmentPipe.Transport agent = new LiveSegmentPipe.Transport() {
      @Override public void check() {}
      @Override public JSONObject post(JSONObject body) throws Exception {
        if (body.optBoolean("close")) return new JSONObject().put("status", 200).put("body", new JSONObject().put("closed", true).toString());
        // The warm post hangs until the deadline cancels it, then fails as the drain sees it.
        if (!cancelled.await(5, TimeUnit.SECONDS)) throw new IllegalStateException("never cancelled");
        throw new java.io.IOException("cancelled");
      }
      @Override public void cancelInFlight() { cancelled.countDown(); }
    };
    LiveCaptureController controller = new LiveCaptureController(new LiveCaptureController.Host() {
      @Override public boolean open(long epoch) { return true; }
      @Override public LiveCaptureController.Capture capture(String id, LiveCaptureController.Sink sink, LiveCaptureOptions options) {
        return new LiveCaptureController.Capture() {
          @Override public String captureId() { return id; }
          @Override public boolean echoCancelled() { return true; }
          @Override public void start() {}
          @Override public long stopAndWait() { return 0; }
          @Override public void cancelPending() {}
          @Override public void requestStop() {}
          @Override public void interrupt(String reason) {}
        };
      }
      @Override public void frames(String id, JSONArray frames, JSONArray vad, float peak) {}
      @Override public void ended(String id, String error) {}
      @Override public void transcript(String id, JSONObject value, String error) { if (error != null) { codes.add(error); reported.countDown(); } }
    }, 200);
    try {
      String id = "00000000-0000-4000-8000-000000000007";
      controller.start(controller.reserve(id, 1L), true, (sink, captureId, room) -> {
        LiveSegmentPipe pipe = new LiveSegmentPipe(agent, sink, captureId, room);
        route.set(pipe);
        return pipe;
      }, "room-1", false, new LiveCaptureController.Started() {
        @Override public void started(String captureId, int sampleRate, boolean echoCancelled, boolean piped) {}
        // Should the deadline pass before the start is reported, the start is refused with it instead.
        @Override public void refused(String message, String code) { codes.add(code); reported.countDown(); }
      });
      assertTrue(reported.await(5, TimeUnit.SECONDS));
      assertFalse(route.get().ready().get(5, TimeUnit.SECONDS));
      route.get().close(true, 0).get(5, TimeUnit.SECONDS);
      assertEquals(List.of("TRANSPORT"), codes);
    } finally {
      controller.shutdown();
    }
  }

  @Test public void aVadProbeOpensOneDetectorThatTheNextCaptureTakes() throws Exception {
    File bundle = Files.createTempDirectory("eliza-vad-").toFile();
    AtomicInteger contexts = new AtomicInteger(), destroyed = new AtomicInteger(), opened = new AtomicInteger(), closed = new AtomicInteger();
    InferenceSession session = new InferenceSession(bundle, new File(bundle, "m"), new File(bundle, "l"), null, Collections.emptyMap(), new InferenceSession.VadOps() {
      @Override public boolean supported() { return true; }
      @Override public long createContext(String bundlePath) { return contexts.incrementAndGet(); }
      @Override public void destroyContext(long context) { destroyed.incrementAndGet(); }
      @Override public long open(long context) { return 10 + opened.incrementAndGet(); }
      @Override public float[] processBatch(long handle, float[] pcm16kMono) { return new float[] {0.1f}; }
      @Override public void reset(long handle) {}
      @Override public void close(long handle) { closed.incrementAndGet(); }
    });
    try {
      for (int i = 0; i < 5; i++) assertTrue(LiveVoiceCapture.vadAvailable(session));
      assertEquals(List.of(1, 1, 0), List.of(contexts.get(), opened.get(), closed.get()));
      session.openVad().close();
      assertTrue(LiveVoiceCapture.vadAvailable(session));
      assertEquals(List.of(1, 1, 1), List.of(contexts.get(), opened.get(), closed.get()));
      assertTrue(LiveVoiceCapture.vadAvailable(session));
      session.trimMemory();
      assertEquals(List.of(1, 1), List.of(closed.get(), destroyed.get()));
      assertTrue(LiveVoiceCapture.vadAvailable(session));
      assertEquals(List.of(2, 2), List.of(contexts.get(), opened.get()));
    } finally {
      session.close();
      bundle.delete();
    }
    assertFalse(LiveVoiceCapture.vadAvailable(session));
  }
}
