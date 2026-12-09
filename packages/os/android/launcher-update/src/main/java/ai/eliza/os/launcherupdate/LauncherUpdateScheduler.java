// spec/os/launcherUpdate/index.md, "A background update commits only on Android 12 or newer after startup, while the phone is unlocked, asleep, quiet and silently updatable"
package ai.eliza.os.launcherupdate;

import android.content.Context;
import androidx.work.BackoffPolicy;
import androidx.work.Constraints;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;
import java.util.concurrent.TimeUnit;

public final class LauncherUpdateScheduler {
  private static final Constraints CONSTRAINTS = new Constraints.Builder()
    .setRequiredNetworkType(NetworkType.UNMETERED)
    .setRequiresBatteryNotLow(true)
    .build();

  private LauncherUpdateScheduler() {}

  public static String periodicWorkName(Context context) {
    return context.getPackageName() + ".eliza-launcher-auto-update";
  }

  public static String bootWorkName(Context context) {
    return context.getPackageName() + ".eliza-launcher-boot-update";
  }

  public static void ensureScheduled(Context context) {
    Context app = context.getApplicationContext();
    PeriodicWorkRequest periodic = new PeriodicWorkRequest.Builder(
      LauncherUpdateWorker.class, 6, TimeUnit.HOURS, 1, TimeUnit.HOURS)
      .setConstraints(CONSTRAINTS)
      .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 5, TimeUnit.MINUTES)
      .build();
    WorkManager.getInstance(app)
      .enqueueUniquePeriodicWork(periodicWorkName(app), ExistingPeriodicWorkPolicy.UPDATE, periodic);
  }

  public static void scheduleBootCheck(Context context) {
    Context app = context.getApplicationContext();
    OneTimeWorkRequest bootCheck = new OneTimeWorkRequest.Builder(LauncherUpdateWorker.class)
      .setInitialDelay(45, TimeUnit.SECONDS)
      .setConstraints(CONSTRAINTS)
      .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 1, TimeUnit.MINUTES)
      .build();
    WorkManager.getInstance(app)
      .enqueueUniqueWork(bootWorkName(app), ExistingWorkPolicy.REPLACE, bootCheck);
  }
}
