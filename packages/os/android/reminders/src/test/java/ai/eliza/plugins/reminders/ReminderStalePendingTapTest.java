package ai.eliza.plugins.reminders;

import android.app.*;
import android.content.*;
import org.json.*;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;
import java.util.*;
import static org.junit.Assert.*;

/** A full ledger of stale pending taps must not block new reminder notices. */
@RunWith(RobolectricTestRunner.class)
@Config(sdk=Config.OLDEST_SDK,manifest=Config.NONE)
public class ReminderStalePendingTapTest {
 public static class Receiver extends BroadcastReceiver {public void onReceive(Context c,Intent i){}}
 static final class Memory implements SecureStringStore {
  String name;Map<String,String> slots=new HashMap<>();
  Memory(String name){this.name=name;}
  public String identity(){return name;}
  public String read(String key){return slots.get(key);}
  public void write(String key,String value){slots.put(key,value);}
 }
 @Test public void stalePendingTapsAtCapacityDoNotBlockNewNotification()throws Exception{
  Context context=RuntimeEnvironment.getApplication();String name="stale"+UUID.randomUUID().toString().replace("-","");
  Memory memory=new Memory(name);
  ReminderConfiguration config=new ReminderConfiguration(name,name+"-legacy",name+"-taps",name+"-channel","Reminder","Due reminder","Private reminder",name+".REMIND",name+".DECIDE",name+".OPEN",name+"-alarm:",name+"-decision:",name+"-tap:","id","occurrence","decision",name+":",Receiver.class,Activity.class,null);
  // 512 pending taps for reminders that no longer exist: consume() can never
  // accept them (retained() is false), yet prepare() used to throw forever.
  JSONObject rows=new JSONObject();char[] a=new char[64];Arrays.fill(a,'a');String hex=new String(a);
  for(int i=0;i<512;i++){
   JSONObject target=new JSONObject().put("sourceId","source").put("sourceRevision",hex)
    .put("reminderId","gone"+i).put("occurrenceId","occurrence"+i).put("revision",hex);
   rows.put(UUID.randomUUID().toString(),new JSONObject().put("target",target).put("state","pending").put("order",i+1));
  }
  memory.write(config.tapSlot,rows.toString());
  ReminderEngine engine=ReminderEngine.get(context,config,c->memory);
  engine.schedule("reminder","Synthetic reminder","Owned fixture",System.currentTimeMillis()+100,null,null);
  String occurrence=engine.read("reminder").getString("occurrenceId");
  while(System.currentTimeMillis()<engine.read("reminder").getLong("at"))Thread.sleep(1);
  engine.dispatch(new Intent(config.remindAction).putExtra(config.idExtra,"reminder").putExtra(config.occurrenceExtra,occurrence));
  NotificationManager manager=context.getSystemService(NotificationManager.class);
  boolean noticed=false;
  for(android.service.notification.StatusBarNotification notice:manager.getActiveNotifications())
   if(config.notificationTag("reminder").equals(notice.getTag()))noticed=true;
  assertTrue("New reminder notification posted despite stale pending taps",noticed);
  assertEquals("posted",engine.read("reminder").getString("status"));
  JSONObject ledger=new JSONObject(memory.read(config.tapSlot));
  assertTrue("Stale pending rows evicted",ledger.length()<512);
 }
}
