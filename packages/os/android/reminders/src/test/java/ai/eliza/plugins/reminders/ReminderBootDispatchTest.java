package ai.eliza.plugins.reminders;

import android.app.*;
import android.content.*;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;
import java.util.*;
import static org.junit.Assert.*;

/** Corrupt reminder storage must not crash boot/time-change dispatch. */
@RunWith(RobolectricTestRunner.class)
@Config(sdk=Config.OLDEST_SDK,manifest=Config.NONE)
public class ReminderBootDispatchTest {
 public static class Receiver extends BroadcastReceiver {public void onReceive(Context c,Intent i){}}
 static final class Memory implements SecureStringStore {
  String name;Map<String,String> slots=new HashMap<>();
  Memory(String name){this.name=name;}
  public String identity(){return name;}
  public String read(String key){return slots.get(key);}
  public void write(String key,String value){slots.put(key,value);}
 }
 @Test public void corruptEnvelopeDoesNotCrashBootDispatch()throws Exception{
  Context context=RuntimeEnvironment.getApplication();String name="boot"+UUID.randomUUID().toString().replace("-","");
  Memory memory=new Memory(name);
  ReminderConfiguration config=new ReminderConfiguration(name,name+"-legacy",name+"-taps",name+"-channel","Reminder","Due reminder","Private reminder",name+".REMIND",name+".DECIDE",name+".OPEN",name+"-alarm:",name+"-decision:",name+"-tap:","id","occurrence","decision",name+":",Receiver.class,Activity.class,null);
  // Damaged envelope on disk before the engine first reads storage.
  context.getSharedPreferences(config.envelopeName,Context.MODE_PRIVATE).edit().putString("envelope","not json").commit();
  ReminderEngine engine=ReminderEngine.get(context,config,c->memory);
  // Pre-fix each of these threw IllegalStateException out of onReceive.
  engine.dispatch(new Intent(Intent.ACTION_BOOT_COMPLETED));
  engine.dispatch(new Intent(Intent.ACTION_TIME_CHANGED));
  engine.dispatch(new Intent(Intent.ACTION_TIMEZONE_CHANGED));
  engine.dispatch(new Intent(Intent.ACTION_MY_PACKAGE_REPLACED));
  // Storage itself stays fail-closed for API callers.
  try{engine.list();fail("corrupt storage accepted");}catch(RuntimeException expected){}
 }
}
