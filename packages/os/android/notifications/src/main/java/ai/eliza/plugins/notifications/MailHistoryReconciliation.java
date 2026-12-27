// spec/os/android/notificationProjection.md, "A new-mail count counts the notices still unread, a notice the shade cap withdrew included"
package ai.eliza.plugins.notifications;

import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.*;
import org.json.*;

/**
 * Durable mailbox-history reconciliation for a host's background new-mail check. Durable metadata only:
 * no message contents, token, send, archive or read-state mutation.
 *
 * <p>Android-free so its ordering is testable on a JVM. The host supplies encrypted durable storage for one
 * state slot (keep the slot name stable), an owner fence that
 * throws once the selection, credential or owner changed, and a poster backed by its notification channel.
 * The state format (version 1) is stable across hosts: installed state keeps its meaning.
 */
public final class MailHistoryReconciliation {
 /** Encrypted durable storage for the host's state slot. {@link #write} commits before returning. */
 public interface Store {String read()throws Exception;void write(String value)throws Exception;}
 /** Throws when the selection, credential or owner this work was admitted for changed. */
 public interface Guard {void check()throws Exception;}
 /** Content-free notices keyed by an opaque ledger key. */
 public interface Poster {boolean allowed();boolean active(String key);void post(String key);void cancel(String key);
  /**
   * Posts with the number of new-mail notices the ledger still holds as not opened, read, deleted or
   * denied when this notice is reserved, this one included; a notice the shade cap withdrew still
   * counts. A notice leaves the ledger once a later committed page passes a withdrawn one or a shown
   * one outlives its lifetime, so this is a lower bound, not the inbox's unread total. The default
   * shows no count; a host that chooses to show one overrides this method.
   */
  default void post(String key,int count){post(key);}
 }
 /** Upper bound on retained notice identities; overflow refuses the page instead of truncating it. */
 public static final int MAXIMUM_NOTICES=1000;
 /** Upper bound on notices shown at once; a newer arrival withdraws the oldest shown one. */
 public static final int MAX_ACTIVE_NOTICES=5;
 /** Consecutive authorization refusals before the grant is reported unavailable. */
 public static final int MAXIMUM_AUTH_FAILURES=3;
 private static final long LIFETIME_MS=86400000L;
 private final Store store;private final Guard guard;private final Poster poster;
 public MailHistoryReconciliation(Store store,Guard guard,Poster poster){this.store=java.util.Objects.requireNonNull(store);this.guard=java.util.Objects.requireNonNull(guard);this.poster=java.util.Objects.requireNonNull(poster);}
 public static List<String> keys(JSONObject value){List<String> keys=new ArrayList<>();value.keys().forEachRemaining(keys::add);return keys;}
 public static String id(String value){if(value==null||!value.matches("[A-Za-z0-9_-]{1,256}"))throw new IllegalArgumentException("Invalid Gmail identity");return value;}
 public static String revision(String value){if(value==null||!value.matches("[1-9][0-9]{0,19}"))throw new IllegalArgumentException("Invalid Gmail history");return value;}
 public static String hash(String value)throws Exception{byte[] bytes=MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8));StringBuilder out=new StringBuilder();for(byte b:bytes)out.append(String.format(Locale.ROOT,"%02x",b&255));return out.toString();}
 public static String optional(JSONObject value,String key)throws Exception {Object item=value.get(key);if(item==JSONObject.NULL)return null;if(!(item instanceof String)||((String)item).isEmpty())throw new IllegalArgumentException("Invalid Gmail field");return (String)item;}
 public JSONObject state()throws Exception{guard.check();String raw=store.read();if(raw==null)throw new SecurityException("Mail reconciliation disabled");JSONObject state=new JSONObject(raw);if(state.getInt("version")!=1)throw new IllegalArgumentException("Unknown Gmail state");return state;}
 private void save(JSONObject state)throws Exception{guard.check();store.write(state.toString());}
 public static JSONObject initial(JSONObject binding)throws Exception{return new JSONObject().put("version",1).put("binding",binding).put("historyId",JSONObject.NULL).put("pageToken",JSONObject.NULL).put("lastPageHistory",JSONObject.NULL).put("notices",new JSONObject()).put("incompleteCatchup",true).put("lastSyncAt",0).put("status","waiting");}
 public JSONObject query()throws Exception{JSONObject s=state();return new JSONObject().put("startHistoryId",s.get("historyId")).put("pageToken",s.get("pageToken"));}
 /** Every event and continuation is committed together, before notifications or final watermark use. */
 public void accept(JSONObject page,long now)throws Exception{
  JSONObject s=state(),binding=s.getJSONObject("binding");String start=optional(s,"historyId"),token=optional(s,"pageToken");
  if(page.getInt("version")!=1||!binding.getString("grantId").equals(page.getString("grantId"))||!Objects.equals(start,optional(page,"startHistoryId")))throw new SecurityException("Gmail page binding changed");
  String status=page.getString("status"),current=optional(page,"historyId"),checkpoint=optional(page,"checkpoint"),next=optional(page,"nextPageToken");JSONArray events=page.getJSONArray("events");
  if(events.length()>2000)throw new IllegalArgumentException("Gmail page exceeds bounds");
  if(status.equals("baseline-required")||status.equals("reset-required")){
   if(!page.getBoolean("backfillRequired")||events.length()!=0||checkpoint!=null||next!=null)throw new IllegalArgumentException("Invalid Gmail baseline");
   if(status.equals("baseline-required")){if(start!=null)throw new IllegalArgumentException("Unexpected Gmail baseline");revision(current);}
   else if(start==null||current!=null)throw new IllegalArgumentException("Invalid Gmail reset");
   // A profile watermark starts future observation quietly; it never claims missed mail was read.
   s.put("historyId",current==null?JSONObject.NULL:current).put("pageToken",JSONObject.NULL).put("lastPageHistory",JSONObject.NULL).put("incompleteCatchup",true).put("status",status.equals("reset-required")?"history-expired":"watching-new-mail").put("lastSyncAt",now).put("authFailures",0);save(s);return;
  }
  if(!status.equals("page")||start==null||page.getBoolean("backfillRequired"))throw new IllegalArgumentException("Invalid Gmail page");
  BigInteger floor=new BigInteger(revision(start)),ceiling=new BigInteger(revision(current));if(ceiling.compareTo(floor)<0)throw new IllegalArgumentException("History reversed");
  if(next!=null&&(next.length()>4096||next.equals(token)||checkpoint!=null)||next==null&&!current.equals(checkpoint))throw new IllegalArgumentException("Invalid Gmail checkpoint");
  String prior=optional(s,"lastPageHistory");BigInteger previous=prior==null?floor:new BigInteger(revision(prior));
  Set<String> seen=new HashSet<>();JSONObject notices=s.getJSONObject("notices");String last=null;
  // Only retire records behind an already committed checkpoint, never the current batch.
  // Pending, active and captured notices keep their durable identity. A shown or ambiguous post older than
  // the notice lifetime has timed out; the cursor already passed its message, so retiring it cannot repost.
  if(token==null){JSONObject tap=s.optJSONObject("tap");for(String key:keys(notices)){
   JSONObject notice=notices.getJSONObject(key);String phase=notice.getString("phase");
   if(tap!=null&&key.equals(tap.optString("key"))||notice.isNull("historyId")||new BigInteger(revision(notice.getString("historyId"))).compareTo(floor)>0)continue;
   boolean terminal=Set.of("opened","withdrawn","denied").contains(phase);
   boolean expired=Set.of("posted","uncertain","dispatching").contains(phase)&&now-notice.getLong("createdAt")>=LIFETIME_MS&&!poster.active(key);
   if(terminal||expired){poster.cancel(key);notices.remove(key);}
  }}
  for(int i=0;i<events.length();i++){
   JSONObject e=events.getJSONObject(i);String history=revision(e.getString("historyId")),type=e.getString("type"),message=id(e.getString("messageId")),thread=id(e.getString("threadId"));
   if(!Set.of("message-added","message-deleted","labels-added","labels-removed").contains(type))throw new IllegalArgumentException("Invalid Gmail event");
   BigInteger number=new BigInteger(history);if(number.compareTo(previous)<0||number.compareTo(floor)<=0||number.compareTo(ceiling)>0||prior!=null&&number.compareTo(new BigInteger(prior))<=0)throw new IllegalArgumentException("Unordered Gmail history");previous=number;last=history;
   String event=history+":"+type+":"+message;if(!event.equals(e.getString("id"))||!seen.add(event))throw new IllegalArgumentException("Invalid Gmail event identity");
   JSONArray labels=e.getJSONArray("labelIds");if(labels.length()>100)throw new IllegalArgumentException("Gmail labels exceed bounds");Set<String> labelIds=new HashSet<>();for(int j=0;j<labels.length();j++)labelIds.add(id(labels.getString(j)));
   if(type.equals("message-added")&&(!(e.opt("messageAvailable") instanceof Boolean)||!e.getBoolean("messageAvailable")&&!labelIds.isEmpty()))throw new IllegalArgumentException("Gmail current message availability required");
   String key=hash(binding.getString("generation")+":"+binding.getString("accountRef")+":"+binding.getString("grantId")+":"+message);
   if(type.equals("message-added")&&e.getBoolean("messageAvailable")&&labelIds.contains("INBOX")&&labelIds.contains("UNREAD")&&!labelIds.contains("SPAM")&&!labelIds.contains("TRASH")&&!notices.has(key))notices.put(key,new JSONObject().put("messageId",message).put("threadId",thread).put("phase","pending").put("historyId",history).put("createdAt",now));
   if(type.equals("message-deleted")||type.equals("labels-removed")&&(labelIds.contains("INBOX")||labelIds.contains("UNREAD"))){JSONObject notice=notices.optJSONObject(key);if(notice!=null){notice.put("phase","withdrawn");notice.remove("capped");}}
  }
  // Bound retained notice identities without forgetting a current pagination batch. Refuse overflow:
  // never truncate an event page or advance a checkpoint past unsaved events.
  if(notices.length()>MAXIMUM_NOTICES)throw new IllegalStateException("Gmail notice history full");
  s.put("historyId",next==null?checkpoint:start).put("pageToken",next==null?JSONObject.NULL:next).put("lastPageHistory",next==null?JSONObject.NULL:last==null?s.get("lastPageHistory"):last).put("status",next==null?"watching-new-mail":"catching-up").put("lastSyncAt",now).put("authFailures",0);save(s);
 }
 /** Reservation precedes the OS side effect. Ambiguous dispatch is never automatically replayed. */
 public void publish()throws Exception{
  JSONObject s=state(),notices=s.getJSONObject("notices");List<String> ordered=keys(notices);
  // Oldest first, so the shade cap keeps the newest arrivals.
  ordered.sort((x,y)->{JSONObject a=notices.optJSONObject(x),b=notices.optJSONObject(y);return older(a,b)?-1:older(b,a)?1:0;});
  for(String key:ordered){
   guard.check();JSONObject n=notices.getJSONObject(key);String phase=n.getString("phase");
   if(phase.equals("withdrawn")){poster.cancel(key);continue;}
   if(phase.equals("dispatching")){n.put("phase",poster.active(key)?"posted":"uncertain");save(s);continue;}
   if(!phase.equals("pending"))continue;
   if(!poster.allowed()){n.put("phase","denied");save(s);continue;}
   // A notice the shade cap withdrew (marked capped) is still unread mail; read or deleted mail is not.
   int count=0;for(String other:keys(notices)){JSONObject o=notices.getJSONObject(other);String p=o.getString("phase");if(Set.of("pending","dispatching","posted","uncertain").contains(p)||p.equals("withdrawn")&&o.optBoolean("capped"))count++;}
   // Keep the shade bounded: withdraw the oldest shown notices (never a captured tap) before a new one.
   List<String> withdrawn=new ArrayList<>();JSONObject tap=s.optJSONObject("tap");
   while(true){
    String oldest=null;int shown=0;
    for(String other:keys(notices)){
     JSONObject o=notices.getJSONObject(other);if(!Set.of("posted","uncertain").contains(o.getString("phase"))||!poster.active(other))continue;shown++;
     if(tap!=null&&other.equals(tap.optString("key")))continue;
     if(oldest==null||older(o,notices.getJSONObject(oldest)))oldest=other;
    }
    if(shown<MAX_ACTIVE_NOTICES||oldest==null)break;
    notices.getJSONObject(oldest).put("phase","withdrawn").put("capped",true);withdrawn.add(oldest);
   }
   if(!withdrawn.isEmpty()){save(s);for(String other:withdrawn)poster.cancel(other);guard.check();}
   n.put("phase","dispatching");save(s);
   guard.check();try{poster.post(key,count);n.put("phase",poster.active(key)?"posted":"uncertain");}catch(SecurityException denied){n.put("phase","denied");}save(s);return;
  }
 }
 private static String historyOf(JSONObject row){return row.isNull("historyId")?"0":row.optString("historyId","0");}
 private static boolean older(JSONObject a,JSONObject b){int c=Long.compare(a.optLong("createdAt"),b.optLong("createdAt"));return c!=0?c<0:new BigInteger(historyOf(a)).compareTo(new BigInteger(historyOf(b)))<0;}
 public boolean hasPending()throws Exception{JSONObject notices=state().getJSONObject("notices");for(String key:keys(notices))if("pending".equals(notices.getJSONObject(key).getString("phase")))return true;return false;}
 public void failure(String status)throws Exception{if(!Set.of("unsupported","retrying","grant-unavailable","capacity-reached").contains(status))throw new IllegalArgumentException();JSONObject s=state();s.put("status",status).put("lastAttemptAt",System.currentTimeMillis());save(s);}
 /**
  * Records one more consecutive authorization refusal and returns the count: retrying below the limit,
  * grant-unavailable at it. An accepted page resets the count. Shown notices are left to time out.
  */
 public int authFailure()throws Exception{JSONObject s=state();int count=s.optInt("authFailures",0)+1;s.put("authFailures",count).put("status",count>=MAXIMUM_AUTH_FAILURES?"grant-unavailable":"retrying").put("lastAttemptAt",System.currentTimeMillis());save(s);return count;}
 public JSONObject status()throws Exception{JSONObject s=state();int uncertain=0,denied=0;JSONObject notices=s.getJSONObject("notices");for(String key:keys(notices)){String phase=notices.getJSONObject(key).getString("phase");if(phase.equals("uncertain")||phase.equals("dispatching"))uncertain++;if(phase.equals("denied"))denied++;}return new JSONObject().put("status",s.getString("status")).put("lastSyncAt",s.getLong("lastSyncAt")).put("incompleteCatchup",s.getBoolean("incompleteCatchup")).put("uncertainNotices",uncertain).put("deniedNotices",denied).put("grantId",s.getJSONObject("binding").getString("grantId"));}
 public void capture(String key)throws Exception{capture(key,false);}
 public void capture(String key,boolean question)throws Exception{if(key==null||!key.matches("[a-f0-9]{64}"))return;JSONObject s=state(),record=s.getJSONObject("notices").optJSONObject(key);if(question&&!poster.active(key))return;if(record==null||!Set.of("posted","dispatching","uncertain").contains(record.getString("phase")))return;s.put("tap",new JSONObject().put("key",key).put("token",UUID.randomUUID().toString()).put("question",question));save(s);}
 public JSONObject pending()throws Exception{JSONObject s=state(),tap=s.optJSONObject("tap");if(tap==null)return new JSONObject();JSONObject n=s.getJSONObject("notices").optJSONObject(tap.getString("key"));if(tap.optBoolean("question")&&!poster.active(tap.getString("key")))return new JSONObject();if(n==null||!Set.of("posted","dispatching","uncertain").contains(n.getString("phase")))return new JSONObject();JSONObject binding=s.getJSONObject("binding");return new JSONObject().put("token",tap.getString("token")).put("grantId",binding.getString("grantId")).put("credentialId",binding.getString("credentialId")).put("userId",binding.getString("userId")).put("generation",binding.getString("generation")).put("question",tap.optBoolean("question")).put("messageId",n.getString("messageId")).put("threadId",n.getString("threadId"));}
 public void releaseQuestion(String token)throws Exception{JSONObject s=state(),tap=s.getJSONObject("tap");if(!tap.getString("token").equals(token)||!tap.optBoolean("question"))throw new SecurityException("Gmail question changed");s.remove("tap");save(s);}
 public void consume(String token)throws Exception{JSONObject s=state(),tap=s.getJSONObject("tap");if(tap.optBoolean("question")&&!poster.active(tap.getString("key")))throw new SecurityException("Gmail notice unavailable");if(!tap.getString("token").equals(token))throw new SecurityException("Gmail tap changed");String key=tap.getString("key");s.getJSONObject("notices").getJSONObject(key).put("phase","opened");s.remove("tap");save(s);poster.cancel(key);}
}
