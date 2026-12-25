// spec/os/voice/liveCapture.md, "A routed capture sends its segments only to the owner's agent, in order and bounded, and a stop cuts them off"; spec/os/voice/liveCapture.md, "Over a playing reply, sustained voice asks the owner's agent for the words heard so far, and only those words are reported"
package ai.eliza.voice;

import java.util.ArrayDeque;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executor;
import java.util.concurrent.RejectedExecutionException;
import org.json.*;

/**
 * Bounded in-memory route from a live capture's VAD segments to an agent's streaming ASR session
 * ({@code POST /api/asr/local-inference/live}). The host supplies the {@link Transport}: it posts
 * one JSON body to the agent of the owner who started the capture and {@link Transport#check}
 * throws once that owner, runtime or enrollment changed, so no audio, cleanup or retry ever reaches
 * a different owner. Nothing is persisted or retried. Frames offered before the session is warmed
 * ({@link #ready}) wait within the bounds and are sent only once the warm post succeeds; a close
 * without discard before then, even before draining starts, still warms first and sends them after
 * it. {@link #expire} ends a session that is not warm by the caller's deadline as TRANSPORT, and
 * does nothing once it is warm, cancelled or finished. {@link #cutoff} drops frames and VAD edges after
 * an explicit Stop; {@link #close} with discard drops queued audio and cancels the request in flight, otherwise the
 * captured tail is sent and the server close is acknowledged through the returned future.
 * {@link #hearSoFar} asks the session for the words heard so far after every queued frame, one
 * ask at a time; its answer reaches {@link LiveCaptureController.Pipe.Sink#soFar} before any later
 * final. Failures are reported once as BUSY, BACKPRESSURE, INVALID_AUDIO, TRANSPORT or ASR_FAILED.
 */
public final class LiveSegmentPipe implements LiveCaptureController.Pipe {
 public interface Transport {void check()throws Exception;JSONObject post(JSONObject body)throws Exception;default void cancelInFlight(){}}
 // The queue holds about 4 s of 32 ms frames, so a slow final (the POST carrying speech-end waits for
 // it) does not end the capture, with a hard cap on queued JSON.
 public static final int MAX_QUEUED_FRAMES=4000/32,MAX_QUEUED_CHARS=1024*1024,MAX_BATCH_CHARS=128*1024;
 private final Transport transport;private final LiveCaptureController.Pipe.Sink sink;private final String sessionId,roomId;
 private record Batch(String encoded,int frames,boolean soFar){}
 private static final String EMPTY_BATCH="{\"frames\":[],\"vad\":[]}";
 private final ArrayDeque<Batch> queued=new ArrayDeque<>();
 private int queuedFrames,queuedChars;
 private final CompletableFuture<Boolean> closed=new CompletableFuture<>(),ready=new CompletableFuture<>();
 @Override public CompletableFuture<Boolean> ready(){return ready;}
 private boolean closing,cancelled,finished,warmed,soFarWaiting;private double cutoff=Double.POSITIVE_INFINITY;
 public LiveSegmentPipe(Transport transport,LiveCaptureController.Pipe.Sink sink,String sessionId,String roomId){
  if(!sessionId.matches("[a-fA-F0-9-]{36}")||roomId!=null&&roomId.length()>128)throw new IllegalArgumentException("Invalid voice identity");
  this.transport=transport;this.sink=sink;this.sessionId=sessionId;this.roomId=roomId;
 }
 /** Starts draining on the executor; false (and BUSY) when it refuses the work. */
 @Override public boolean start(Executor executor){try{executor.execute(this::drain);return true;}catch(RejectedExecutionException stopped){fail("BUSY");return false;}}
 @Override public boolean offer(JSONArray frames,JSONArray vad){
  if(frames.length()==0&&vad.length()==0)return true;
  try{
   JSONObject batch=new JSONObject().put("frames",frames).put("vad",vad);
   String encoded=batch.toString();
   synchronized(this){
    if(closing||finished)return false;
    if(frames.length()<=32&&encoded.length()<=MAX_BATCH_CHARS&&queuedFrames+frames.length()<=MAX_QUEUED_FRAMES&&queuedChars+encoded.length()<=MAX_QUEUED_CHARS){
     queued.add(new Batch(encoded,frames.length(),false));queuedFrames+=frames.length();queuedChars+=encoded.length();notifyAll();return true;
    }
   }
   fail("BACKPRESSURE");return false;
  }catch(Exception invalid){fail("INVALID_AUDIO");return false;}
 }
 @Override public synchronized void cutoff(double at){cutoff=Math.min(cutoff,at);}
 @Override public synchronized boolean canHearSoFar(){return !(closing||finished||soFarWaiting||cutoff<Double.POSITIVE_INFINITY);}
 /** Marks the last queued batch, or queues an empty one, to ask for the words heard so far; false while one waits, after a cutoff, or once closing. */
 @Override public synchronized boolean hearSoFar(){
  if(!canHearSoFar())return false;
  Batch last=queued.pollLast();
  if(last==null&&queuedChars+EMPTY_BATCH.length()>MAX_QUEUED_CHARS)return false;
  if(last==null)queuedChars+=EMPTY_BATCH.length();
  queued.addLast(last==null?new Batch(EMPTY_BATCH,0,true):new Batch(last.encoded(),last.frames(),true));
  soFarWaiting=true;notifyAll();return true;
 }
 /** The warm-up deadline passed: decided under this lock against the drain marking the session warm. */
 @Override public void expire(){fail("TRANSPORT",true);}
 @Override public CompletableFuture<Boolean> close(boolean discard,double at){
  synchronized(this){cutoff=Math.min(cutoff,at);closing=true;cancelled|=discard;if(cancelled)clearQueue();notifyAll();}
  if(discard)transport.cancelInFlight();return closed;
 }

 private void fail(String code){fail(code,false);}
 private void fail(String code,boolean warmup){
  boolean report;
  synchronized(this){if(warmup&&(warmed||cancelled||finished))return;report=!cancelled&&!finished;cancelled=true;closing=true;clearQueue();notifyAll();}
  try{transport.cancelInFlight();if(report)sink.failed(code);}
  finally{
   // Rejected work has no drainer. Failed cancellation or notification cannot strand these futures.
   if("BUSY".equals(code)){synchronized(this){finished=true;}ready.complete(false);closed.complete(false);}
  }
 }
 private void clearQueue(){queued.clear();queuedFrames=0;queuedChars=0;} // Under this lock.
 private Batch poll(){ // Under this lock.
  Batch batch=queued.poll();if(batch==null)return null;
  queuedChars-=batch.encoded().length();queuedFrames-=batch.frames();return batch;
 }
 private JSONObject body(JSONObject batch,boolean soFar)throws JSONException{
  JSONObject body=new JSONObject().put("sessionId",sessionId);if(roomId!=null)body.put("roomId",roomId);
  if(batch!=null){
   JSONArray frames=new JSONArray(),edges=new JSONArray();double limit;synchronized(this){limit=cutoff;}
   JSONArray source=batch.getJSONArray("frames"),vad=batch.getJSONArray("vad");
   for(int i=0;i<source.length();i++){JSONObject frame=source.getJSONObject(i);if(frame.getDouble("timestamp")<=limit)frames.put(frame);}
   for(int i=0;i<vad.length();i++){JSONObject edge=vad.getJSONObject(i);if(edge.getDouble("timestampMs")<=limit)edges.put(edge);}
   body.put("frames",frames).put("vad",edges);
   if(soFar&&limit==Double.POSITIVE_INFINITY)body.put("soFar",true);
  }else body.put("close",true);
  return body;
 }
 private static JSONObject heard(JSONObject value)throws JSONException{
  if(!(value.opt("turnId") instanceof String turn)||!(value.opt("text") instanceof String text)||turn.isEmpty()||turn.length()>128||text.length()>65536)throw new IllegalStateException("Invalid transcript");
  JSONObject projected=new JSONObject().put("turnId",turn).put("text",text);
  double level=value.optDouble("levelDbfs",Double.NaN);
  if(Double.isFinite(level)&&level<=0)projected.put("levelDbfs",level);
  return projected;
 }
 private static JSONObject soFarOf(JSONObject value)throws JSONException{
  JSONObject projected=heard(value);
  double heardMs=value.optDouble("heardMs",Double.NaN);
  if(!projected.has("levelDbfs")||!Double.isFinite(heardMs)||heardMs<0||heardMs>=3600000)throw new IllegalStateException("Invalid transcript");
  return projected.put("heardMs",(long)heardMs);
 }
 /** A final's mode: an explicit JSON null is no mode, not the word "null" optString returns. */
 static String modeOf(JSONObject value){return value.isNull("mode")?"unknown":value.optString("mode","unknown");}
 private void reply(JSONObject response,boolean asked)throws Exception{
  if(asked)synchronized(this){soFarWaiting=false;}
  int status=response.getInt("status");JSONObject value=new JSONObject(response.getString("body"));
  synchronized(this){if(cancelled)return;}
  if(status==502&&"ASR_FAILED".equals(value.optString("code"))){sink.failed("ASR_FAILED");return;}
  if(status!=200)throw new IllegalStateException("ASR route unavailable");
  JSONObject soFarValue=value.optJSONObject("soFar"),finalValue=value.optJSONObject("final");
  JSONObject soFar=soFarValue==null?null:soFarOf(soFarValue),projected=finalValue==null?null:heard(finalValue);
  if(projected!=null){
   projected.put("mode",modeOf(finalValue));
   double latency=finalValue.optDouble("asrFinalFromSpeechEndMs",Double.NaN);
   if(Double.isFinite(latency)&&latency>=0&&latency<3600000)projected.put("asrFinalFromSpeechEndMs",latency);
  }
  synchronized(this){if(cancelled)return;}
  if(soFar!=null)sink.soFar(soFar);
  if(projected!=null)sink.result(projected);
 }
 private void drain(){
  boolean serverClosed=false;
  try{
   // Queued audio is sent only after the session is warm; a cancellation has already dropped it.
   boolean abandoned;synchronized(this){abandoned=cancelled;}
   if(!abandoned){
    transport.check();JSONObject warm=body(new JSONObject(EMPTY_BATCH),false);
    JSONObject response=transport.post(warm);transport.check();
    if(response.optInt("status")!=200)throw new IllegalStateException("ASR startup unavailable");
    reply(response,false);
    boolean live;synchronized(this){live=!cancelled;warmed=live;}
    ready.complete(live);
   }else ready.complete(false);
   for(;;){
    Batch batch;
    synchronized(this){if(queued.isEmpty()&&!closing)wait(250);batch=poll();if(batch==null&&closing)break;}
    transport.check();
    if(batch==null)continue;
    synchronized(this){if(cancelled)continue;}
    JSONObject request=body(new JSONObject(batch.encoded()),batch.soFar());
    boolean asks=request.optBoolean("soFar");
    if(batch.soFar()&&!asks)synchronized(this){soFarWaiting=false;}
    if(request.getJSONArray("frames").length()==0&&request.getJSONArray("vad").length()==0&&!asks)continue;
    JSONObject response=transport.post(request);transport.check();reply(response,asks);
   }
  }catch(Exception failure){fail("TRANSPORT");}
  finally{
   ready.complete(false);
   // A failed last segment still closes the server session (502 ASR_FAILED with closed).
   try{transport.check();JSONObject response=transport.post(body(null,false));transport.check();reply(response,false);int status=response.optInt("status");JSONObject value=new JSONObject(response.getString("body"));serverClosed=(status==200||status==502&&"ASR_FAILED".equals(value.optString("code")))&&value.optBoolean("closed");}
   catch(Exception unavailable){/* A changed enrollment must never receive even this cleanup. */}
   synchronized(this){finished=true;clearQueue();}
   closed.complete(serverClosed);
  }
 }
}
