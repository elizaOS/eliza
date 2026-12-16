// spec/os/launcherUpdate/index.md, "Story: Read the update channel"
package ai.eliza.os.launcherupdate;

import android.content.Context;
import java.io.IOException;

public final class LauncherUpdateEndpoint {
  public static final String DEBUG_MANIFEST_URL_KEY = "manifestUrl";

  private LauncherUpdateEndpoint() {}

  public static String manifestUrl(Context context, LauncherUpdateConfig config) throws IOException {
    if (!config.debugBuild()) {
      return LauncherUpdatePolicy.resolveManifestUrl(false, config.manifestUrl(), null, config.allowedHosts(), false);
    }
    String override = context.getSharedPreferences(config.debugPrefsName(), Context.MODE_PRIVATE)
      .getString(DEBUG_MANIFEST_URL_KEY, null);
    return LauncherUpdatePolicy.resolveManifestUrl(
      true,
      config.manifestUrl(),
      override,
      config.allowedHosts(),
      config.allowCleartextLoopbackInDebug()
    );
  }
}
