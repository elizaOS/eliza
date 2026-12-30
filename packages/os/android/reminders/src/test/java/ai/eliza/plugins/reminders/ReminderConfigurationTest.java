package ai.eliza.plugins.reminders;

import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;
import static org.junit.Assert.*;

@RunWith(RobolectricTestRunner.class)
@Config(sdk=Config.OLDEST_SDK,manifest=Config.NONE)
public class ReminderConfigurationTest {
 public static class Receiver extends BroadcastReceiver {public void onReceive(Context c,Intent i){}}
 private static ReminderConfiguration configuration(String channelName,String publicTitle,String questionActionLabel){
  return new ReminderConfiguration("cfg_envelope","cfg_fallback","cfg_taps","cfg_channel",channelName,"Due reminder",publicTitle,"cfg.REMIND","cfg.DECIDE","cfg.OPEN","cfg-alarm:","cfg-decision:","cfg-tap:","id","occurrence","decision","cfg:",Receiver.class,Activity.class,questionActionLabel);
 }
 @Test public void aConfigurationFieldOfOnlyUnicodeSpacesIsBlank(){
  assertEquals("Reminders",configuration("Reminders","Reminder","Ask assistant").channelName);
  for(String blank:new String[]{"  ","\u00a0\u2003","\u3000","\u0007","\u001b"}){
   assertThrows(IllegalArgumentException.class,()->configuration(blank,"Reminder",null));
   assertThrows(IllegalArgumentException.class,()->configuration("Reminders",blank,null));
   assertThrows(IllegalArgumentException.class,()->configuration("Reminders","Reminder",blank));
  }
 }
}
