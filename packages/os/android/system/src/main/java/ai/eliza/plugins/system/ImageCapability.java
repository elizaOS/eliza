package ai.eliza.plugins.system;

import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;

public final class ImageCapability {
    public static final int FEATURE_VERSION = 1;
    private static final String PACKAGE = "[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+";

    private final boolean launcherBuild;
    private final boolean debugBuild;
    private final boolean testMocks;
    private final int provisioningResource;
    private Boolean imageFacts;

    public ImageCapability(boolean launcherBuild, boolean debugBuild, boolean testMocks, int provisioningResource) {
        if (provisioningResource < 0) throw new IllegalArgumentException("Invalid provisioning resource");
        this.launcherBuild = launcherBuild;
        this.debugBuild = debugBuild;
        this.testMocks = testMocks;
        this.provisioningResource = provisioningResource;
    }

    public static String featureName(String packageName) {
        if (packageName == null || !packageName.matches(PACKAGE)) {
            throw new IllegalArgumentException("Invalid package");
        }
        return packageName + ".aosp_image";
    }

    public static boolean admitted(
            boolean launcherBuild,
            boolean debugBuild,
            boolean testMocks,
            boolean systemInstalled,
            boolean provisioned,
            boolean imageFeature) {
        return launcherBuild && !debugBuild && !testMocks && systemInstalled && provisioned && imageFeature;
    }

    public boolean provisioned(Context context) {
        if (!launcherBuild || debugBuild || testMocks || context == null) return false;
        try {
            return systemInstalled(context)
                    && (provisioningResource == 0 || context.getResources().getBoolean(provisioningResource));
        } catch (RuntimeException unavailable) {
            return false;
        }
    }

    public boolean admitted(Context context) {
        if (!provisioned(context)) return false;
        synchronized (this) {
            if (imageFacts == null) {
                Context app = context.getApplicationContext() == null ? context : context.getApplicationContext();
                boolean feature;
                try {
                    PackageManager packages = app.getPackageManager();
                    feature = systemInstalled(app)
                            && packages != null
                            && packages.hasSystemFeature(featureName(app.getPackageName()), FEATURE_VERSION);
                } catch (RuntimeException unreadable) {
                    feature = false;
                }
                imageFacts = feature;
            }
            return imageFacts;
        }
    }

    private static boolean systemInstalled(Context context) {
        ApplicationInfo info = context.getApplicationInfo();
        return info != null && (info.flags & ApplicationInfo.FLAG_SYSTEM) != 0;
    }
}
