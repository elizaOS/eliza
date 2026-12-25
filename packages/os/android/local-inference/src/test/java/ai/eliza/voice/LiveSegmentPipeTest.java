// spec/os/voice/liveCapture.md, "Over a playing reply, sustained voice asks the owner's agent for the words heard so far, and only those words are reported"
package ai.eliza.voice;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public final class LiveSegmentPipeTest {
  private static final class Agent implements LiveSegmentPipe.Transport {
    final List<JSONObject> posted = Collections.synchronizedList(new ArrayList<>());
    volatile boolean hears = true;
    @Override public void check() {}
    @Override public JSONObject post(JSONObject body) throws Exception {
      posted.add(body);
      JSONObject reply = new JSONObject().put("ok", true);
      if (body.optBoolean("close")) reply.put("closed", true);
      if (body.optBoolean("soFar") && hears) reply.put("soFar", new JSONObject().put("turnId", "turn-1").put("text", "wait what").put("heardMs", 704).put("levelDbfs", -27.5));
      JSONArray vad = body.optJSONArray("vad");
      if (vad != null && vad.length() > 0 && "speech-end".equals(vad.getJSONObject(0).optString("type")))
        reply.put("final", new JSONObject().put("turnId", "turn-1").put("text", "wait what time is it").put("mode", "batch").put("levelDbfs", -30));
      return new JSONObject().put("status", 200).put("body", reply.toString());
    }
    List<String> shapes() {
      List<String> shapes = new ArrayList<>();
      synchronized (posted) {
        for (JSONObject body : posted) shapes.add(body.has("frames") ? body.optJSONArray("frames").length() + (body.optBoolean("soFar") ? " soFar" : "") : "close");
      }
      return shapes;
    }
  }

  private static final class Heard implements LiveCaptureController.Pipe.Sink {
    final List<String> events = Collections.synchronizedList(new ArrayList<>());
    @Override public void result(JSONObject value) { events.add("final " + value.optString("text") + " " + value.optDouble("levelDbfs")); }
    @Override public void failed(String code) { events.add("failed " + code); }
    @Override public void soFar(JSONObject value) {
      events.add("soFar " + value.optString("turnId") + " " + value.optString("text") + " " + value.optLong("heardMs") + " " + value.optDouble("levelDbfs"));
    }
  }

  private static JSONArray frames(int count, long at) throws Exception {
    JSONArray frames = new JSONArray();
    for (int i = 0; i < count; i++) frames.put(new JSONObject().put("pcm16", "AA==").put("timestamp", at + i));
    return frames;
  }

  private static JSONArray edge(String type, long at) throws Exception {
    return new JSONArray().put(new JSONObject().put("type", type).put("timestampMs", at));
  }

  private static void until(BooleanSupplier done, String what) throws Exception {
    long end = System.nanoTime() + 5_000_000_000L;
    while (!done.getAsBoolean()) {
      assertTrue(what, System.nanoTime() < end);
      Thread.sleep(2);
    }
  }

  @Test public void anAskRidesAfterItsFramesOneWaitsAtATimeAndItsAnswerComesBeforeTheFinal() throws Exception {
    Agent agent = new Agent();
    Heard heard = new Heard();
    LiveSegmentPipe pipe = new LiveSegmentPipe(agent, heard, "00000000-0000-4000-8000-0000000000a1", null);
    assertTrue(pipe.offer(frames(2, 1_000), edge("speech-start", 1_000)));
    assertTrue(pipe.canHearSoFar());
    assertTrue(pipe.hearSoFar());
    assertFalse(pipe.canHearSoFar());
    assertFalse(pipe.hearSoFar());
    assertTrue(pipe.offer(frames(1, 1_100), new JSONArray()));
    assertTrue(pipe.start(Executors.newSingleThreadExecutor()));
    until(() -> agent.posted.size() == 3 && heard.events.size() == 1, "the marked batch is answered and the next one taken");
    agent.hears = false;
    assertTrue(pipe.hearSoFar());
    until(pipe::hearSoFar, "an answer without words so far frees the next ask");
    until(() -> agent.posted.size() == 5, "the second empty ask is posted");
    assertTrue(pipe.offer(frames(1, 1_200), edge("speech-end", 1_200)));
    assertTrue(pipe.close(false, Double.POSITIVE_INFINITY).get(5, TimeUnit.SECONDS));
    assertEquals(List.of("0", "2 soFar", "1", "0 soFar", "0 soFar", "1", "close"), agent.shapes());
    assertEquals(List.of("soFar turn-1 wait what 704 -27.5", "final wait what time is it -30.0"), heard.events);
    assertFalse(pipe.hearSoFar());
  }

  @Test public void aStopCutoffDropsAWaitingAskAndRefusesAnother() throws Exception {
    Agent agent = new Agent();
    Heard heard = new Heard();
    LiveSegmentPipe pipe = new LiveSegmentPipe(agent, heard, "00000000-0000-4000-8000-0000000000a2", "room-1");
    assertTrue(pipe.offer(frames(2, 1_000), edge("speech-start", 1_000)));
    assertTrue(pipe.hearSoFar());
    pipe.cutoff(1_000);
    assertFalse(pipe.hearSoFar());
    assertTrue(pipe.start(Executors.newSingleThreadExecutor()));
    assertTrue(pipe.close(false, 1_000).get(5, TimeUnit.SECONDS));
    assertEquals(List.of("0", "1", "close"), agent.shapes());
    assertEquals(List.of(), heard.events);
  }
  @Test public void anExplicitNullModeIsUnknownNotTheWordNull() throws Exception {
    assertEquals("unknown", LiveSegmentPipe.modeOf(new JSONObject("{\"mode\":null}")));
    assertEquals("unknown", LiveSegmentPipe.modeOf(new JSONObject("{}")));
    assertEquals("batch", LiveSegmentPipe.modeOf(new JSONObject().put("mode", "batch")));
  }
}
