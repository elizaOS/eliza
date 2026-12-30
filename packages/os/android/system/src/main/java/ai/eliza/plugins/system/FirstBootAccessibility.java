package ai.eliza.plugins.system;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.os.UserManager;
import android.provider.Settings;
import android.util.Log;

public final class FirstBootAccessibility {
    private static final String TAG = "ElizaFirstBootA11y";
    public static final String DEFAULT_PREFS_NAME = "eliza_first_boot_setup";
    public static final String DEFAULT_KEY_INITIALIZED = "eliza_a11y_boot_initialized";
    private static final String PACKAGE_SEGMENT = "[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+";
    private static final String CLASS_SEGMENT = "([A-Za-z_][A-Za-z0-9_$]*\\.)*[A-Za-z_][A-Za-z0-9_$]*";

    private FirstBootAccessibility() {}

    public static boolean isRelevantBootAction(String action) {
        return Intent.ACTION_BOOT_COMPLETED.equals(action)
                || Intent.ACTION_LOCKED_BOOT_COMPLETED.equals(action)
                || Intent.ACTION_USER_UNLOCKED.equals(action)
                || Intent.ACTION_MY_PACKAGE_REPLACED.equals(action);
    }

    public static boolean isValidComponent(String componentName) {
        if (componentName == null) return false;
        int slash = componentName.indexOf('/');
        if (slash <= 0 || slash != componentName.lastIndexOf('/') || slash == componentName.length() - 1) {
            return false;
        }
        String pkg = componentName.substring(0, slash);
        String cls = componentName.substring(slash + 1);
        if (cls.startsWith(".")) cls = cls.substring(1);
        return pkg.matches(PACKAGE_SEGMENT) && cls.matches(CLASS_SEGMENT);
    }

    public static boolean shouldEnableOnFirstBoot(
            boolean userUnlocked,
            boolean systemInstalled,
            boolean hasWriteSecureSettings,
            int bootCount,
            boolean alreadyInitialized) {
        return userUnlocked && systemInstalled && hasWriteSecureSettings && bootCount == 1 && !alreadyInitialized;
    }

    public static String appendComponent(String existing, String component) {
        if (!isValidComponent(component)) {
            throw new IllegalArgumentException("Invalid accessibility component: " + component);
        }
        if (existing == null || existing.codePoints().allMatch(c -> Character.isWhitespace(c) || Character.isSpaceChar(c))) return component;
        String[] parts = existing.split(":");
        for (String part : parts) {
            if (component.equals(part.trim())) return existing;
        }
        return existing + ":" + component;
    }

    public static boolean imageGrantsSecureSettings(Context context) {
        if (context == null) return false;
        ApplicationInfo info = context.getApplicationInfo();
        return info != null
                && (info.flags & ApplicationInfo.FLAG_SYSTEM) != 0
                && context.checkSelfPermission(Manifest.permission.WRITE_SECURE_SETTINGS)
                        == PackageManager.PERMISSION_GRANTED;
    }

    public static boolean isFirstBoot(Context context) {
        if (context == null) return false;
        return Settings.Global.getInt(context.getContentResolver(), Settings.Global.BOOT_COUNT, 0) == 1;
    }

    public static boolean enableOnceOnFirstBoot(Context context, String componentName) {
        return enableOnceOnFirstBoot(context, componentName, DEFAULT_PREFS_NAME, DEFAULT_KEY_INITIALIZED);
    }

    public static boolean enableOnceOnFirstBoot(
            Context context,
            String componentName,
            String prefsName,
            String keyInitialized) {
        if (context == null || !isValidComponent(componentName)) return false;
        UserManager users = context.getSystemService(UserManager.class);
        if (users != null && !users.isUserUnlocked()) {
            Log.i(TAG, "Deferring first-boot accessibility enablement until user unlock");
            return false;
        }
        Context appContext = context.getApplicationContext() == null ? context : context.getApplicationContext();
        SharedPreferences prefs = appContext.getSharedPreferences(prefsName, Context.MODE_PRIVATE);
        boolean initialized = prefs.getBoolean(keyInitialized, false);
        if (!shouldEnableOnFirstBoot(
                true,
                (appContext.getApplicationInfo() != null
                        && (appContext.getApplicationInfo().flags & ApplicationInfo.FLAG_SYSTEM) != 0),
                appContext.checkSelfPermission(Manifest.permission.WRITE_SECURE_SETTINGS)
                        == PackageManager.PERMISSION_GRANTED,
                Settings.Global.getInt(appContext.getContentResolver(), Settings.Global.BOOT_COUNT, 0),
                initialized)) {
            return false;
        }
        try {
            String existing = Settings.Secure.getString(
                    appContext.getContentResolver(),
                    Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
            Settings.Secure.putString(
                    appContext.getContentResolver(),
                    Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES,
                    appendComponent(existing, componentName));
            Settings.Secure.putInt(
                    appContext.getContentResolver(),
                    Settings.Secure.ACCESSIBILITY_ENABLED,
                    1);
            prefs.edit().putBoolean(keyInitialized, true).apply();
            Log.i(TAG, "Enabled accessibility service on first boot: " + componentName);
            return true;
        } catch (RuntimeException denied) {
            Log.w(TAG, "Skipping automatic accessibility enablement: " + denied.getMessage());
            return false;
        }
    }
}
