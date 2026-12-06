// spec/os/launcherUpdate/index.md, "A background update commits only on Android 12 or newer after startup, while the phone is unlocked, asleep, quiet and silently updatable"
package ai.eliza.os.launcherupdate;

import android.Manifest;
import android.app.admin.DevicePolicyManager;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Build;

public final class LauncherSelfUpdateAuthority {
  public static final String PERMISSION_INSTALL_SELF_UPDATES = "android.permission.INSTALL_SELF_UPDATES";

  public enum Mode {
    OS_PRIVILEGED,
    MANAGED_DEVICE_OWNER,
    STANDARD_APK,
    UNAUTHORIZED
  }

  private LauncherSelfUpdateAuthority() {}

  public static boolean isDeviceOwner(Context context) {
    if (context == null) return false;
    try {
      DevicePolicyManager dpm = context.getSystemService(DevicePolicyManager.class);
      return dpm != null && dpm.isDeviceOwnerApp(context.getPackageName());
    } catch (RuntimeException unavailable) {
      return false;
    }
  }

  public static boolean hasInstallSelfUpdates(Context context) {
    return context != null
      && context.checkSelfPermission(PERMISSION_INSTALL_SELF_UPDATES) == PackageManager.PERMISSION_GRANTED;
  }

  public static boolean canRequestPackageInstalls(Context context) {
    if (context == null) return false;
    try {
      return context.getPackageManager().canRequestPackageInstalls();
    } catch (RuntimeException unavailable) {
      return false;
    }
  }

  public static boolean hasUpdateWithoutUserAction(Context context) {
    return context != null
      && context.checkSelfPermission(Manifest.permission.UPDATE_PACKAGES_WITHOUT_USER_ACTION) == PackageManager.PERMISSION_GRANTED;
  }

  public static Mode resolveMode(Context context) {
    return resolveMode(hasInstallSelfUpdates(context), isDeviceOwner(context), canRequestPackageInstalls(context));
  }

  public static Mode resolveMode(boolean installSelfUpdates, boolean deviceOwner, boolean canRequestInstalls) {
    if (installSelfUpdates) return Mode.OS_PRIVILEGED;
    if (deviceOwner) return Mode.MANAGED_DEVICE_OWNER;
    if (canRequestInstalls) return Mode.STANDARD_APK;
    return Mode.UNAUTHORIZED;
  }

  public static boolean selfUpdateAdmitted(Context context) {
    return resolveMode(context) != Mode.UNAUTHORIZED;
  }

  public static boolean mayRequest(Context context, int archiveTargetSdk) {
    return mayRequest(
      Build.VERSION.SDK_INT,
      hasInstallSelfUpdates(context),
      isDeviceOwner(context),
      canRequestPackageInstalls(context),
      hasUpdateWithoutUserAction(context),
      archiveTargetSdk
    );
  }

  public static boolean mayRequest(
    int api,
    boolean installSelfUpdates,
    boolean deviceOwner,
    boolean canRequestInstalls,
    boolean updateWithoutUserAction,
    int archiveTargetSdk
  ) {
    if (api < 31) return false;
    if (installSelfUpdates) return true;
    if (deviceOwner) return true;
    return canRequestInstalls && updateWithoutUserAction && archiveTargetSdk >= minimumTargetSdk(api);
  }

  static int minimumTargetSdk(int api) {
    return switch (api) {
      case 31, 32 -> 29;
      case 33 -> 30;
      case 34 -> 31;
      case 35 -> 33;
      case 36 -> 34;
      default -> 35;
    };
  }
}
