// spec/os/launcherUpdate/index.md, "Story: Install an update"
package ai.eliza.os.launcherupdate;

import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentSender;
import android.content.pm.PackageInstaller;
import android.net.Uri;
import android.provider.Settings;
import androidx.core.content.IntentCompat;

public final class UpdateStatusReceiver extends BroadcastReceiver {
  static final String RECEIPT_REQUIRED = "ai.eliza.os.launcherupdate.UPDATE_RECEIPT_REQUIRED";

  static String platformStatusAction(Context context) {
    return context.getPackageName() + ".ELIZA_UPDATE_PLATFORM_STATUS";
  }

  private static Uri callbackIdentity(String scheme, String activation, int session) {
    return Uri.parse(scheme + "-status:" + activation + "/" + session);
  }

  static IntentSender sender(Context context, LauncherUpdateConfig config, String activation, int session) {
    Intent callback = new Intent(context, UpdateStatusReceiver.class)
      .setAction(platformStatusAction(context))
      .setData(callbackIdentity(config.bindingScheme(), activation, session));
    return PendingIntent.getBroadcast(
      context, session, callback, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_MUTABLE
    ).getIntentSender();
  }

  @Override public void onReceive(Context context, Intent callback) {
    if (context == null || callback == null || !platformStatusAction(context).equals(callback.getAction())) return;
    try {
      LauncherUpdateCoordinator coordinator = LauncherUpdateCoordinator.getIfConfigured();
      if (coordinator == null) return;
      var record = LauncherUpdateCoordinator.UpdatePause.store(context).read();
      int session = callback.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1);
      int status = callback.getIntExtra(PackageInstaller.EXTRA_STATUS, Integer.MIN_VALUE);
      if (record == null || !record.committing || record.session != session || status == Integer.MIN_VALUE
        || !callbackIdentity(coordinator.config().bindingScheme(), record.id, record.session).toString().equals(callback.getDataString())
        || record.boot != Settings.Global.getInt(context.getContentResolver(), Settings.Global.BOOT_COUNT)
        || !record.signer.equals(LauncherUpdateCoordinator.appSigner(context))) {
        return;
      }
      Intent confirmation = null;
      if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
        var current = context.getPackageManager().getPackageInstaller().getSessionInfo(session);
        if (current == null || !current.isSealed() || !LauncherUpdateCoordinator.UpdatePause.binds(context, coordinator.config(), record, current)) {
          return;
        }
        confirmation = IntentCompat.getParcelableExtra(callback, Intent.EXTRA_INTENT, Intent.class);
        if (confirmation != null && UpdateConfirmationReceipt.ACTION_CONFIRM_INSTALL.equals(confirmation.getAction())
          && confirmation.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1) != session) {
          return;
        }
        if (!UpdateConfirmationReceipt.capture(context, record, confirmation)) return;
      } else {
        UpdateConfirmationReceipt.retire(context, record);
        if (status != PackageInstaller.STATUS_SUCCESS && status != PackageInstaller.STATUS_FAILURE_ABORTED) {
          LauncherUpdateCoordinator.recordHardInstallFailure(context, record.targetCode, record.targetDigest);
        }
      }
      Intent forwarded = new Intent(LauncherUpdateCoordinator.updateStatusAction(context))
        .setPackage(context.getPackageName())
        .putExtra(PackageInstaller.EXTRA_SESSION_ID, session)
        .putExtra(PackageInstaller.EXTRA_STATUS, status)
        .putExtra(RECEIPT_REQUIRED, true);
      if (confirmation != null) forwarded.putExtra(Intent.EXTRA_INTENT, confirmation);
      coordinator.onStatusBroadcast(forwarded);
    } catch (Exception unavailable) {}
  }
}
