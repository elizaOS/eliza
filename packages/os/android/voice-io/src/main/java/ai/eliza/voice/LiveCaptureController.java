// spec/os/voice/microphone.md, "Story: Share the microphone between live capture and dictation"; spec/os/voice/microphone.md, "Story: Dictate a draft while live capture was running"; spec/os/voice/liveCapture.md, "A routed capture sends its segments only to the owner's agent, in order and bounded, and a stop cuts them off"; spec/os/voice/liveCapture.md, "Over a playing reply, sustained voice asks the owner's agent for the words heard so far, and only those words are reported"
// Copied from eliza-develop plugins/plugin-local-inference/native/android/src/main/java/ai/eliza/voice/LiveCaptureController.java
package ai.eliza.voice;

import java.util.Collection;
import java.util.Collections;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * One host's live microphone capture with VAD ({@link Capture}) and, when the host asks for it, the
 * bounded route of its VAD segments to the owner's agent ({@link Pipe}). The capture, VAD and pipe
 * engines are supplied by the host; this class and the microphone slot are framework-free.
 * A plugin keeps only its bridge, permission prompt and lifecycle; this class owns the ordering:
 *
 * <ul>
 *   <li>{@link #reserve} takes the per-capture admission before the permission prompt, so a Stop,
 *       pause or replacement during the prompt or native startup cancels it without waiting.
 *   <li>{@link #start} (on the capture worker) replaces any running capture, opens the microphone
 *       while the agent's ASR session warms (the pipe holds what is heard until then, and a session
 *       not ready within {@code PIPE_READY_MS} fails as {@code TRANSPORT}), publishes cancellation
 *       before native startup and re-checks the host's gate after it.
 *   <li>Frames, transcripts and end events reach the host only while the capture's admission and
 *       the host's {@link Host#open} gate for its epoch both hold. Piped frames are never handed to
 *       the host (the host receives an empty frame list with the VAD edges and level).
 *   <li>{@link #stop} applies the Stop cutoff to the pipe immediately and reports whether the agent
 *       acknowledged the server-side close; discard drops the captured tail.
 *   <li>A pipe failure before the start is reported refuses the start with the failure code
 *       instead of ending a capture the host never saw.
 *   <li>{@link #cancelAll} (pause, destroy) discards everything; a pause first reports the running
 *       capture ended ({@link #PAUSED}), and {@link #pause} keeps a reservation held by a permission
 *       prompt. {@link #interrupt} ends the running capture with a reason (for example a phone call)
 *       without blocking the caller, and refuses a start still in progress with that reason. Each,
 *       even with no capture running, refuses an automatic reopen until a user-initiated start.
 *   <li>{@link #requestDraft} hands the microphone to a draft recording only after the running
 *       capture's release receipt ({@link LocalMicrophoneLease.Slot#requestDraft}).
 * </ul>
 *
 * No Capacitor types: hosts adapt {@link Host}, {@link Started} and {@link Stopped} to their bridge.
 */
public final class LiveCaptureController {
 /** The host's lifecycle gate and event sink. Event methods may run on capture threads. */
 /** One live capture: the microphone source and its VAD, releasing the microphone slot through {@link LiveCaptureResource}. */
 public interface Capture {
  String captureId();
  boolean echoCancelled();
  void start()throws Exception;
  /** Waits until the source released; throws when the release is unconfirmed. */
  long stopAndWait();
  /** Marks cancellation without waiting for native startup. */
  void cancelPending();
  void requestStop();
  void interrupt(String reason);
 }
 /** Where a capture delivers its frames, VAD edges and end. */
 public interface Sink {
  void frames(String captureId,JSONArray frames,JSONArray vad,float peak);
  void ended(String captureId,String error);
  /** A reply is still playing over this capture, which is routed to the owner's agent, and no ask for the words heard so far waits for its answer. Runs on the capture thread. */
  default boolean canHearSoFar(String captureId){return false;}
  /** Asks the owner's agent for the words heard so far, after every frame already delivered; false when the capture is not routed or an ask still waits. */
  default boolean hearSoFar(String captureId){return false;}
 }
 /** The bounded route of one capture's VAD segments to the owner's agent. */
 public interface Pipe {
  interface Sink {void result(JSONObject value);void failed(String code);default void soFar(JSONObject value){}}
  boolean start(Executor executor);
  CompletableFuture<Boolean> ready();
  /** The warm-up deadline passed: fail once as {@code TRANSPORT} unless {@link #ready} already succeeded or the pipe was cancelled or finished. */
  void expire();
  boolean offer(JSONArray frames,JSONArray vad);
  /** No ask waits for its answer, and the pipe is neither cut off nor closing. */
  boolean canHearSoFar();
  /** Asks for the words heard so far after every frame offered; false while an ask waits, after the cutoff, or once closing. */
  boolean hearSoFar();
  void cutoff(double atMs);
  CompletableFuture<Boolean> close(boolean discard,double atMs);
 }
 public interface Host {
  /** True while the host may deliver events for a capture admitted at {@code epoch}. */
  boolean open(long epoch);
  /** Startup may be stricter than delivery of an interrupted capture. */
  default boolean canStart(long epoch){return open(epoch);}
  /** Runs on the serial capture worker immediately before native acquisition.
   * Hosts release another microphone mode here, or throw to refuse the start. */
  default void beforeCapture(long epoch,boolean reopen)throws Exception{}
  /** The capture for {@code id} with the gate timing, so-far asks and reopen flag of {@code options}. */
  Capture capture(String id,Sink sink,LiveCaptureOptions options)throws Exception;
  void frames(String id,JSONArray frames,JSONArray vad,float peak);
  void ended(String id,String error);
  /** A piped final transcript ({@code error} null) or a pipe failure code ({@code value} null). */
  default void transcript(String id,JSONObject value,String error){}
  /** A reply is still playing; see {@link Sink#canHearSoFar}. Runs on the capture thread. */
  default boolean replying(String id){return false;}
  /** The words the owner's agent heard so far in the open segment of capture {@code id}: {@code {turnId, text, heardMs, levelDbfs}}. */
  default void heardSoFar(String id,JSONObject value){}
 }
 /** Opens the owner-bound pipe for one capture; throws when no owner is enrolled. */
 public interface Route { Pipe open(Pipe.Sink sink,String id,String roomId)throws Exception; }
 public interface Started {
  void started(String id,int sampleRate,boolean echoCancelled,boolean piped);
  void refused(String message,String code);
 }
 public interface Stopped { void stopped(String id,long durationMs,boolean serverClosed); }

 public static final String CANCELLED="Recording cancelled",CAPTURE="capture",PAUSED="paused";
 static final String INTERRUPTED="Voice was interrupted",SESSION_UNAVAILABLE="Agent voice session unavailable";
 static final long PIPE_READY_MS=10000,PIPE_CLOSE_MS=12000;
 public static final int SAMPLE_RATE=16000;

 private final Host host;
 private final ExecutorService worker=Executors.newSingleThreadExecutor();
 // One thread plus one waiting slot: a pipe completes its close before its drain thread returns to the
 // pool, so a back-to-back start (or an interrupt right after a stop) waits for that thread instead of
 // being refused as busy. A second waiting task is still refused rather than queued without bound.
 private final ExecutorService stopWorker=new ThreadPoolExecutor(1,1,30,TimeUnit.SECONDS,new ArrayBlockingQueue<>(1));
 private final ExecutorService pipeWorker=new ThreadPoolExecutor(1,1,30,TimeUnit.SECONDS,new ArrayBlockingQueue<>(1));
 private final ScheduledThreadPoolExecutor readyTimer=new ScheduledThreadPoolExecutor(1);
 private final long pipeReadyMs;
 private final LiveCaptureAdmission admission=new LiveCaptureAdmission();
 private final Map<String,Pipe> pipes=new ConcurrentHashMap<>();
 private Capture live; // Confined to worker.
 private volatile Capture current; // The running capture, for interruption off worker.
 private volatile String interrupted; // A call or pause since this host's last capture: an automatic reopen is refused.

 public LiveCaptureController(Host host){this(host,PIPE_READY_MS);}
 /** As above, with the agent session's warm-up deadline (tests shorten it). */
 LiveCaptureController(Host host,long pipeReadyMs){
  if(pipeReadyMs<=0)throw new IllegalArgumentException("Invalid warm-up deadline");
  this.host=host;this.pipeReadyMs=pipeReadyMs;readyTimer.setRemoveOnCancelPolicy(true);
 }

 /** Reserves the admission for {@code id} at the host's {@code epoch}, cancelling any earlier one. */
 public LiveCaptureAdmission.Ticket reserve(String id,long epoch){return admission.begin(id,epoch);}
 /** False once the reservation was stopped, replaced or cancelled (for example after a permission prompt). */
 public boolean current(LiveCaptureAdmission.Ticket ticket){return admission.current(ticket);}
 /** Refuses a reservation that is no longer current: interrupted (its reason) or cancelled. */
 public void refuse(LiveCaptureAdmission.Ticket ticket,Started result){refuse(ticket,new Startup(),result);}

 /**
  * Starts the reserved capture on the capture worker. With a {@code route}, VAD segments go to the
  * agent session {@code ticket.id} (room {@code roomId}) instead of the host. A {@code reopen} (the
  * automatic reopen after a busy hold) is refused after a call or pause since the last capture; a
  * user-initiated start clears that.
  */
 public void start(LiveCaptureAdmission.Ticket ticket,boolean echoCancel,Route route,String roomId,boolean reopen,Started result){start(ticket,LiveCaptureOptions.of(echoCancel),route,roomId,reopen,result);}
 /** As above, with the gate timing and so-far asks of {@code options}. */
 public void start(LiveCaptureAdmission.Ticket ticket,LiveCaptureOptions options,Route route,String roomId,boolean reopen,Started result){
  final String id=ticket.id;final long epoch=ticket.epoch;
  submit(worker,()->{
   String since=interrupted;
   if(reopen&&since!=null){result.refused(CANCELLED.equals(since)?CANCELLED:INTERRUPTED,CANCELLED.equals(since)?null:since);return;}
   final Startup startup=new Startup();
   if(!host.canStart(epoch)||!admission.current(ticket)){refuse(ticket,startup,result);return;}
   if(!reopen)interrupted=null;
   try{if(live!=null){String old=live.captureId();live.stopAndWait();live=null;current=null;closePipe(old,true,now());}}
   catch(RuntimeException unconfirmed){result.refused("Microphone release is unconfirmed",CAPTURE);return;}
   final Pipe pipe;
   final Pipe.Sink pipeSink=new Pipe.Sink(){
    public void result(JSONObject value){if(host.open(epoch)&&admission.events(ticket))host.transcript(id,value,null);}
    public void soFar(JSONObject value){if(host.open(epoch)&&admission.events(ticket))host.heardSoFar(id,value);}
    public void failed(String code){
     if(!admission.events(ticket))return;
     boolean asr="ASR_FAILED".equals(code);
     if(!asr&&startup.hold(code))return;
     if(!asr)admission.stop(id);host.transcript(id,null,code);
    }
   };
   try{
    pipe=route==null?null:route.open(pipeSink,id,roomId);
    if(pipe!=null){
     pipes.put(id,pipe);
     if(!pipe.start(pipeWorker)){pipes.remove(id,pipe);result.refused("Native voice transport busy",null);return;}
     if(!admission.current(ticket))throw new IllegalStateException(CANCELLED);
     // The pipe decides the deadline against its own warm-up and reports a TRANSPORT failure at most once.
     ScheduledFuture<?> late=readyTimer.schedule(pipe::expire,pipeReadyMs,TimeUnit.MILLISECONDS);
     pipe.ready().whenComplete((ready,error)->late.cancel(false));
    }
   }catch(Exception|Error unavailable){
    closePipe(id,true,now());
    // A Stop, pause or replacement while the agent session warmed is a cancellation, not an enrollment failure.
    if(startup.failure()==null&&host.canStart(epoch)&&admission.current(ticket))result.refused("Native voice enrollment unavailable",null);
    else refuse(ticket,startup,result);
    return;
   }
   if(!host.canStart(epoch)||!admission.current(ticket)){closePipe(id,true,now());refuse(ticket,startup,result);return;}
   final Capture next;
   try{
    host.beforeCapture(epoch,reopen);
    if(!host.canStart(epoch)||!admission.current(ticket)){closePipe(id,true,now());refuse(ticket,startup,result);return;}
    next=host.capture(id,new Sink(){
     private boolean admitted(){return host.open(epoch)&&admission.events(ticket);}
     public void frames(String captureId,JSONArray frames,JSONArray vad,float peak){if(!admitted())return;host.frames(captureId,pipe==null?frames:new JSONArray(),vad,peak);if(pipe!=null)pipe.offer(frames,vad);}
     public void ended(String captureId,String error){if(!host.open(epoch)||!admission.end(ticket))return;host.ended(captureId,error);if(error!=null&&pipe!=null)pipe.close(true,now());}
     public boolean canHearSoFar(String captureId){return admitted()&&pipe!=null&&pipe.canHearSoFar()&&host.replying(captureId);}
     public boolean hearSoFar(String captureId){return admitted()&&pipe!=null&&pipe.hearSoFar();}
    },options.reopening(reopen));
   }catch(Exception|Error unavailable){closePipe(id,true,now());result.refused("Live capture could not start",CAPTURE);return;}
   // Publish cancellation before native startup. The callback only marks and schedules: no join on the caller.
   if(!admission.attach(ticket,()->{next.cancelPending();if(pipe!=null&&!admission.events(ticket))pipe.close(true,now());submit(stopWorker,next::requestStop,()->{/* The capture worker's cleanup still stops this source. */});})){closePipe(id,true,now());refuse(ticket,startup,result);return;}
   try{
    next.start();
    // Published before the ticket runs: an interrupt either refuses this start or reaches the capture.
    current=next;
    if(!host.canStart(epoch)||!admission.run(ticket)||!startup.report()){admission.discard(ticket);boolean released=retire(next);closePipe(id,true,now());if(!released)result.refused("Microphone release is unconfirmed",CAPTURE);else refuse(ticket,startup,result);return;}
    live=next;result.started(id,SAMPLE_RATE,next.echoCancelled(),pipe!=null);
   }catch(Exception|Error failure){
    boolean released=retire(next);closePipe(id,true,now());
    // A cancellation or call during native startup fails it on purpose: refuse with that cause.
    if(!released)result.refused("Microphone release is unconfirmed",CAPTURE);
    else if(host.canStart(epoch)&&admission.current(ticket))result.refused("Live capture could not start",CAPTURE);else refuse(ticket,startup,result);
   }
  },()->result.refused("Voice unavailable",null));
 }

 /**
  * Stops {@code id}. Frames and VAD edges after {@code cutoffMs} (wall clock) never reach the agent;
  * {@code discard} drops the tail. {@code serverClosed} is false when the agent did not confirm the close.
  */
 public void stop(String id,boolean discard,double cutoffMs,Stopped result){
  final double cutoff=Double.isFinite(cutoffMs)?cutoffMs:now();
  Pipe pipe=pipes.get(id);
  if(pipe!=null)pipe.cutoff(cutoff);
  // Cancelling transport can immediately wake the startup worker. Publish Stop first so that
  // worker observes cancellation when classifying an interrupted warm-up.
  admission.stop(id,discard);
  if(pipe!=null&&discard)pipe.close(true,cutoff);
  submit(worker,()->{
   long duration=0;
   if(live!=null&&live.captureId().equals(id)){
    try{duration=live.stopAndWait();live=null;current=null;}
    catch(RuntimeException unconfirmed){closePipe(id,true,cutoff);result.stopped(id,0,false);return;}
   }
   result.stopped(id,duration,closePipe(id,discard,cutoff));
  },()->result.stopped(id,0,false));
 }

 /** Pause: cancels the reservation and discards the running capture and its pipe. */
 public void cancelAll(){pause(Collections.emptySet());}
 /**
  * Pause while {@code waiting} reservations are held by a permission prompt: they stay admitted,
  * and anything running stops. The running capture is reported ended ({@link #PAUSED}) first.
  */
 public void pause(Collection<LiveCaptureAdmission.Ticket> waiting){end(waiting,true);}
 private void end(Collection<LiveCaptureAdmission.Ticket> waiting,boolean report){
  interrupted=CANCELLED;
  LiveCaptureAdmission.Ticket ended=admission.pause(waiting);
  if(report&&ended!=null)host.ended(ended.id,PAUSED);
  for(Pipe pipe:pipes.values())pipe.close(true,now());
  submit(worker,()->{if(live!=null)retire(live);for(String id:pipes.keySet())closePipe(id,true,now());},()->{/* Shut down: its last task stopped the capture. */});
 }

 /**
  * Ends the running capture with {@code reason} (reported through {@link Host#ended}), or refuses
  * a start still in progress with {@code reason} as its code; never blocks.
  */
 public void interrupt(String reason){
  interrupted=reason;
  LiveCaptureAdmission.Ticket pending=admission.interrupt(reason);
  // A start still warming the agent session stops waiting for it.
  Pipe warming=pending==null?null:pipes.get(pending.id);
  if(warming!=null)warming.close(true,now());
  Capture active=current;
  if(active!=null)submit(stopWorker,()->active.interrupt(reason),()->{/* Shut down: the capture already stopped. */});
 }

 /**
 * Fences automatic reopening, ends the running capture with {@code reason} and asks the microphone
 * slot for a draft: {@code admitted} runs once the capture's release is confirmed (at once on a
 * free slot), {@code refused} when that release is unconfirmed or the slot cannot take a draft.
 */
 public void requestDraft(String reason,Runnable admitted,Runnable refused){requestDraft(LocalMicrophoneLease.PROCESS,reason,admitted,refused);}
 public void requestDraft(LocalMicrophoneLease.Slot slot,String reason,Runnable admitted,Runnable refused){
  interrupt(reason);
  submit(worker,()->{if(!slot.requestDraft(admitted,refused))refused.run();},refused);
 }

 /** Preserve an unconfirmed original owner so no later acquisition can bypass it. */
 private boolean retire(Capture capture){
  try{capture.stopAndWait();if(live==capture)live=null;if(current==capture)current=null;return true;}
  catch(RuntimeException unconfirmed){live=capture;current=capture;return false;}
 }

 /** Runs {@code work} on the capture worker (serialized with start/stop), else {@code refused} on the caller. */
 public void onWorker(Runnable work,Runnable refused){submit(worker,work,refused);}

 /** Terminal: cancels everything and stops the workers after their queued cleanup. */
 public void shutdown(){end(Collections.emptySet(),false);worker.shutdown();stopWorker.shutdown();pipeWorker.shutdown();readyTimer.shutdownNow();}

 /** A refused start: interrupted (its reason), failed in the pipe (its code) or cancelled. */
 private void refuse(LiveCaptureAdmission.Ticket ticket,Startup startup,Started result){
  String reason=admission.reason(ticket),failure=startup.failure();
  if(reason!=null)result.refused(INTERRUPTED,reason);
  else if(failure!=null){admission.discard(ticket);result.refused(SESSION_UNAVAILABLE,failure);}
  else result.refused(CANCELLED,null);
 }
 /** Holds a pipe failure until the start is reported, so it refuses the start instead. */
 private static final class Startup {
  private String failure;private boolean reported;
  synchronized boolean hold(String code){if(reported)return false;if(failure==null)failure=code;return true;}
  synchronized String failure(){return failure;}
  /** False when a failure was held: the start is refused. */
  synchronized boolean report(){if(failure!=null)return false;reported=true;return true;}
 }

 /** Waits only on the capture worker, never a bridge or UI thread. False: server close unconfirmed. */
 private boolean closePipe(String id,boolean discard,double at){
  Pipe pipe=pipes.get(id);if(pipe==null)return true;
  try{return pipe.close(discard,at).get(PIPE_CLOSE_MS,TimeUnit.MILLISECONDS);}
  catch(Exception uncertain){pipe.close(true,at);return false;}
  finally{pipes.remove(id,pipe);}
 }
 private static double now(){return System.currentTimeMillis();}
 private static void submit(Executor executor,Runnable work,Runnable refused){
  try{executor.execute(work);}catch(RejectedExecutionException stopped){refused.run();}
 }
}
