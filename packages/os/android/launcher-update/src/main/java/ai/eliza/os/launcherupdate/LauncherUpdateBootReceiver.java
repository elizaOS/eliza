// spec/os/launcherUpdate/index.md, "A background update commits only on Android 12 or newer after startup, while the phone is unlocked, asleep, quiet and silently updatable"
package ai.eliza.os.launcherupdate;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

public final class LauncherUpdateBootReceiver extends BroadcastReceiver {
  @Override public void onReceive(Context context, Intent intent) {
    if (context == null || intent == null) return;
    String action = intent.getAction();
    if (!Intent.ACTION_BOOT_COMPLETED.equals(action) && !Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) return;
    LauncherUpdateScheduler.ensureScheduled(context);
    LauncherUpdateScheduler.scheduleBootCheck(context);
  }
}
