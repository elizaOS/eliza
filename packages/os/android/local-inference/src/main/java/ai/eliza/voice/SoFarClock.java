// spec/os/voice/liveCapture.md, "Over a playing reply, sustained voice asks the owner's agent for the words heard so far, and only those words are reported"
package ai.eliza.voice;

import java.util.function.BooleanSupplier;

/**
 * When a live capture asks the owner's agent for the words heard so far in its open segment. Pure
 * and confined to the capture's loop thread: one {@link #window} per 32 ms VAD window. The first
 * ask comes once the segment has {@code firstWindows} voiced windows, then one per
 * {@link #EVERY_WINDOWS} more; a quiet window pauses the count and the segment's end restarts it.
 * Asks draw on a bucket of {@link #BUCKET} that refills one per {@link #REFILL_WINDOWS} windows.
 * A due ask goes only while {@code askable} holds (a reply still plays and no ask waits for its
 * answer); until then it stays due, and goes on the first voiced window that can.
 */
public final class SoFarClock {
 public static final int EVERY_WINDOWS=12,BUCKET=4,REFILL_WINDOWS=47;
 /** The clock after one window, and whether that window asks; {@link #taken} spends the ask. */
 public record Step(SoFarClock clock,boolean ask){
  public SoFarClock taken(){return ask?new SoFarClock(clock.firstWindows,clock.voiced,clock.voiced+EVERY_WINDOWS,clock.tokens-1,clock.refill):clock;}
 }
 private final int firstWindows,voiced,nextAt,tokens,refill;
 private SoFarClock(int firstWindows,int voiced,int nextAt,int tokens,int refill){
  this.firstWindows=firstWindows;this.voiced=voiced;this.nextAt=nextAt;this.tokens=tokens;this.refill=refill;
 }
 public static SoFarClock first(int firstWindows){
  if(firstWindows<1)throw new IllegalArgumentException("Invalid so-far run");
  return new SoFarClock(firstWindows,0,firstWindows,BUCKET,0);
 }
 /** {@code askable} is read only for a window that is otherwise due. */
 public Step window(boolean speaking,boolean voicedWindow,BooleanSupplier askable){
  boolean refilled=tokens<BUCKET&&refill+1>=REFILL_WINDOWS;
  int bucket=refilled?tokens+1:tokens,since=refilled||tokens>=BUCKET?0:refill+1;
  if(!speaking)return new Step(new SoFarClock(firstWindows,0,firstWindows,bucket,since),false);
  int heard=voicedWindow?voiced+1:voiced;
  return new Step(new SoFarClock(firstWindows,heard,nextAt,bucket,since),voicedWindow&&heard>=nextAt&&bucket>0&&askable.getAsBoolean());
 }
}
