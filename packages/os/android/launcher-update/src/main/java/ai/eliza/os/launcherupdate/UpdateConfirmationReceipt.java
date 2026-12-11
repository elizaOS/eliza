// spec/os/launcherUpdate/page.md, "Story: Open the launcher while an update is pending"
package ai.eliza.os.launcherupdate;

import ai.eliza.os.launcherupdate.LauncherUpdatePolicy.ConfirmationReceiptStore;
import ai.eliza.os.launcherupdate.RuntimeUpdatePause.Record;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import java.io.File;
import java.io.IOException;

final class UpdateConfirmationReceipt {
  static final String ACTION_CONFIRM_INSTALL = "android.content.pm.action.CONFIRM_INSTALL";
  private static final int MAX_URI = 1024;

  private UpdateConfirmationReceipt() {}

  private static ConfirmationReceiptStore store(Context context) {
    return new ConfirmationReceiptStore(new File(context.getNoBackupFilesDir(), "app-update-confirmation").toPath());
  }

  private static boolean ordinary(Intent intent, int session) {
    if (intent == null || !ACTION_CONFIRM_INSTALL.equals(intent.getAction()) || intent.getPackage() == null || intent.getPackage().isBlank()
      || intent.getComponent() != null || intent.getSelector() != null || intent.getClipData() != null || intent.getSourceBounds() != null
      || intent.getData() != null || intent.getType() != null || intent.getIdentifier() != null || intent.getCategories() != null || intent.getFlags() != 0) {
      return false;
    }
    var extras = intent.getExtras();
    return extras != null && extras.size() == 1 && intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1) == session;
  }

  private static boolean systemTarget(Context context, Intent intent) {
    var target = context.getPackageManager().resolveActivity(intent, PackageManager.MATCH_SYSTEM_ONLY);
    return target != null && target.activityInfo != null && intent.getPackage().equals(target.activityInfo.packageName);
  }

  private static Intent decode(Context context, String uri, int session) {
    if (uri == null || !uri.startsWith("intent:#Intent;") || uri.length() > MAX_URI) return null;
    try {
      Intent intent = Intent.parseUri(uri, Intent.URI_INTENT_SCHEME);
      return ordinary(intent, session) && uri.equals(intent.toUri(Intent.URI_INTENT_SCHEME)) && systemTarget(context, intent) ? intent : null;
    } catch (Exception invalid) {
      return null;
    }
  }

  private static String encode(Context context, Intent intent, int session) {
    if (!ordinary(intent, session)) return "";
    String uri = intent.toUri(Intent.URI_INTENT_SCHEME);
    Intent parsed = decode(context, uri, session);
    return parsed != null && intent.filterEquals(parsed) ? uri : "";
  }

  static synchronized boolean capture(Context context, Record record, Intent intent) throws IOException {
    return store(context).capture(record, encode(context, intent, record.session));
  }

  static synchronized Intent readUnopened(Context context, Record record) throws IOException {
    String uri = store(context).readUnopenedUri(record);
    return uri == null ? null : decode(context, uri, record.session);
  }

  static synchronized boolean markOpened(Context context, Record record, Intent intent) throws IOException {
    return store(context).markOpened(record, encode(context, intent, record.session));
  }

  static synchronized void retire(Context context, Record record) throws IOException {
    store(context).retire(record);
  }
}
