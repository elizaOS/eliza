// spec/os/launcherUpdate/index.md, "A background update commits only on Android 12 or newer after startup, while the phone is unlocked, asleep, quiet and silently updatable"
package ai.eliza.os.launcherupdate;

import android.content.Context;
import androidx.annotation.NonNull;
import androidx.work.Worker;
import androidx.work.WorkerParameters;

public final class LauncherUpdateWorker extends Worker {
  public LauncherUpdateWorker(@NonNull Context context, @NonNull WorkerParameters params) {
    super(context, params);
  }

  @NonNull @Override public Result doWork() {
    LauncherUpdateCoordinator coordinator = LauncherUpdateCoordinator.getIfConfigured();
    if (coordinator == null) return Result.retry();
    LauncherUpdateCoordinator.BackgroundOutcome outcome = coordinator.runBackgroundCycle();
    return outcome == LauncherUpdateCoordinator.BackgroundOutcome.DEFERRED_RETRYABLE
      ? Result.retry()
      : Result.success();
  }

  @Override public void onStopped() {
    LauncherUpdateCoordinator coordinator = LauncherUpdateCoordinator.getIfConfigured();
    if (coordinator != null) coordinator.stopBackgroundCycle();
  }
}
