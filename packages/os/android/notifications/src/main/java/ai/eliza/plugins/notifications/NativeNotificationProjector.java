package ai.eliza.plugins.notifications;

import android.Manifest;
import android.app.Activity;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.service.notification.StatusBarNotification;
import android.system.Os;
import android.system.OsConstants;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import java.io.FileDescriptor;
import java.io.IOException;
import java.nio.file.Path;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import org.json.JSONObject;

/** Native projection of inbox notices. Transport/inbox authority stays outside the presentation layer.
 * Never accepts a producer-provided component, scheme or external URL. */
public final class NativeNotificationProjector {
    private static final String PREFS = "eliza_native_notification_taps";
    private static final String OWNER = "elizaNativeNotificationOwner", TOKEN = "elizaNativeNotificationToken";
    private static final String TAG = "eliza.native.notification:";
    private static final String GROUP = "elizaNativeNotificationGroup";

    /** An explicit JSON null optional field is missing like an absent one, not the word "null". */
    static String field(JSONObject item, String key, String fallback) {
        return item.isNull(key) ? fallback : item.optString(key, fallback);
    }

    public static synchronized boolean post(Context context, Class<? extends Activity> tapComponent, String owner, JSONObject notification) throws Exception {
        java.util.Objects.requireNonNull(tapComponent);
        if (!validOwner(owner)) throw new SecurityException("Invalid notification presentation owner");
        JSONObject item = NativeNotificationInbox.checked(notification);
        if ((Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)
                || !NotificationManagerCompat.from(context).areNotificationsEnabled()) return false;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return false;
        String priority = item.getString("priority");
        JSONObject data = item.optJSONObject("data");
        String ownerType = "reminder".equals(item.getString("category")) && data != null ? data.optString("ownerType", "") : "";
        NotificationChannel selected = NativeNotificationChannels.resolveReminderChannel(manager, priority, ownerType);
        if (manager.getNotificationChannel(selected.getId()) == null) {
            selected.setLockscreenVisibility(android.app.Notification.VISIBILITY_PRIVATE);
            manager.createNotificationChannel(selected);
        }
        if (NativeNotificationChannels.isReminderChannelBlocked(manager, manager.getNotificationChannel(selected.getId()))) return false;
        String id = item.getString("id"), key = owner + ":" + id, token = UUID.randomUUID().toString();
        SharedPreferences receipts = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        // A token whose notification is no longer shown can never be tapped; drop it with this write.
        java.util.Set<String> shown = new java.util.HashSet<>();
        for (StatusBarNotification active : manager.getActiveNotifications()) {
            String shownTag = active.getTag();
            if (active.getId() == 0 && shownTag != null && shownTag.startsWith(TAG)) shown.add(shownTag.substring(TAG.length()));
        }
        SharedPreferences.Editor authority = receipts.edit().putString(key, token);
        for (String stale : receipts.getAll().keySet()) if (!stale.equals(key) && !shown.contains(stale)) authority.remove(stale);
        if (!authority.commit()) throw new IOException("Notification tap authority could not be persisted");
        Intent tap = new Intent(context, tapComponent)
                .setAction(context.getPackageName() + ".NATIVE_NOTIFICATION." + key)
                .setData(new Uri.Builder().scheme("eliza-native-notification").authority(owner).appendPath(id).build())
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP)
                .putExtra(OWNER, owner).putExtra(TOKEN, token).putExtra("notificationId", id)
                .putExtra("category", item.getString("category"));
        String deepLink = field(item, "deepLink", "");
        String group = field(item, "groupKey", "");
        String view = NativeNotificationRoute.view(deepLink, item.getString("category"), group, field(item, "source", null));
        if (view != null) tap.putExtra("deepLink", deepLink);
        if ("chat".equals(view)) {
            for (String field : new String[]{"conversationId", "messageId"}) {
                String value = data == null ? null : data.optString(field, null);
                if (validId(value)) tap.putExtra(field, value.toLowerCase(java.util.Locale.ROOT));
            }
        }
        if (group.length() > 512 || group.chars().anyMatch(Character::isISOControl)) throw new IllegalArgumentException("Invalid notification group");
        android.os.Bundle extras = new android.os.Bundle(); extras.putString(OWNER, owner); extras.putString(GROUP, group);
        android.app.Notification post = new NotificationCompat.Builder(context, selected.getId())
                .setSmallIcon(android.R.drawable.ic_dialog_info).setContentTitle(item.getString("title"))
                .setContentText(item.getString("body")).setStyle(new NotificationCompat.BigTextStyle().bigText(item.getString("body")))
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setAutoCancel(true).setOnlyAlertOnce(true)
                .setContentIntent(PendingIntent.getActivity(context, 0, tap, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE))
                .addExtras(extras).build();
        String tag = TAG + key;
        manager.notify(tag, 0, post);
        if (!listed(manager, tag, owner)) { receipts.edit().remove(key).apply(); return false; }
        if (!group.isEmpty()) {
            SharedPreferences.Editor retired = receipts.edit();
            for (StatusBarNotification active : manager.getActiveNotifications()) {
                String previous = active.getTag();
                if (active.getId() == 0 && previous != null && previous.startsWith(TAG + owner + ":") && !tag.equals(previous)
                        && owner.equals(active.getNotification().extras.getString(OWNER)) && group.equals(active.getNotification().extras.getString(GROUP))) {
                    manager.cancel(previous, 0); retired.remove(previous.substring(TAG.length()));
                }
            }
            if (!retired.commit()) throw new IOException("Replaced notification tap could not be retired");
        }
        return true;
    }

    private static boolean listed(NotificationManager manager, String tag, String owner) throws InterruptedException {
        long end = android.os.SystemClock.elapsedRealtime() + 2000;
        do {
            for (StatusBarNotification active : manager.getActiveNotifications()) {
                if (active.getId() == 0 && tag.equals(active.getTag()) && owner.equals(active.getNotification().extras.getString(OWNER))) return true;
            }
            Thread.sleep(20);
        } while (android.os.SystemClock.elapsedRealtime() < end);
        return false;
    }

    /** Call before native deep-link capture. Only current-profile, private-token taps become routes. */
    public static synchronized boolean onOpened(Context context, Class<? extends Activity> tapComponent, Intent intent, String currentOwner) {
        if (intent == null || !intent.hasExtra(OWNER)) return false;
        String owner = intent.getStringExtra(OWNER), id = intent.getStringExtra("notificationId");
        SharedPreferences receipts = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        boolean verified = validOwner(currentOwner) && currentOwner.equals(owner) && validId(id)
                && (context.getPackageName() + ".NATIVE_NOTIFICATION." + owner + ":" + id).equals(intent.getAction())
                && intent.getComponent() != null && context.getPackageName().equals(intent.getComponent().getPackageName())
                && tapComponent != null && tapComponent.getName().equals(intent.getComponent().getClassName())
                && java.util.Objects.equals(receipts.getString(owner + ":" + id, null), intent.getStringExtra(TOKEN))
                && intent.getStringExtra(TOKEN) != null;
        // Neither a stale profile tap nor an unverified producer route enters the URL buffer.
        intent.setData(null).setAction(Intent.ACTION_MAIN);
        if (!verified) { intent.removeExtra("deepLink"); intent.removeExtra("conversationId"); intent.removeExtra("messageId"); return false; }
        if (!receipts.edit().remove(owner + ":" + id).commit()) {
            intent.removeExtra("deepLink"); intent.removeExtra("conversationId"); intent.removeExtra("messageId"); return false;
        }
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager != null) manager.cancel(TAG + owner + ":" + id, 0);
        int resource = context.getResources().getIdentifier("custom_url_scheme", "string", context.getPackageName());
        String scheme = resource == 0 ? null : context.getString(resource);
        String route = NativeNotificationRoute.uri(scheme, intent.getStringExtra("deepLink"), id,
                intent.getStringExtra("conversationId"), intent.getStringExtra("messageId"));
        if (route != null) intent.setAction(Intent.ACTION_VIEW).setData(Uri.parse(route));
        return true;
    }
    public static synchronized void withdraw(Context context, String owner, String id) throws IOException {
        if (!validOwner(owner) || !validId(id)) throw new SecurityException("Invalid notification withdrawal");
        String key = owner + ":" + id.toLowerCase(java.util.Locale.ROOT);
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager != null) manager.cancel(TAG + key, 0);
        if (!context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().remove(key).commit())
            throw new IOException("Withdrawn notification tap could not be retired");
    }

    public static synchronized Map<String, String> postedReceipts(Context context, String owner) {
        if (!validOwner(owner)) throw new SecurityException("Invalid notification receipt owner");
        String prefix = owner + ":";
        Map<String, String> found = new HashMap<>();
        SharedPreferences receipts = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        for (Map.Entry<String, ?> entry : receipts.getAll().entrySet()) {
            if (!entry.getKey().startsWith(prefix)) continue;
            String id = entry.getKey().substring(prefix.length());
            if (validId(id) && entry.getValue() instanceof String token && validId(token)) found.put(id, token);
        }
        return Collections.unmodifiableMap(found);
    }

    public static synchronized void withdrawIfCurrent(Context context, String owner, String id, String token) throws IOException {
        if (!validOwner(owner) || !validId(id) || !validId(token)) throw new SecurityException("Invalid notification receipt");
        SharedPreferences receipts = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String key = owner + ":" + id.toLowerCase(java.util.Locale.ROOT);
        if (token.equals(receipts.getString(key, null))) withdraw(context, owner, id);
    }

    /** Retire only this transport's exact owner scope, including NMS posts still pending visibility. */
    public static synchronized void retireOwner(Context context, String owner) throws IOException {
        if (!validOwner(owner)) throw new SecurityException("Invalid notification retirement owner");
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        SharedPreferences receipts = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        SharedPreferences.Editor retired = receipts.edit();
        String prefix = owner + ":";
        for (String key : receipts.getAll().keySet()) {
            if (key.startsWith(prefix) && validId(key.substring(prefix.length()))) {
                if (manager != null) manager.cancel(TAG + key, 0);
                retired.remove(key);
            }
        }
        if (manager != null) {
            for (StatusBarNotification active : manager.getActiveNotifications()) {
                String tag = active.getTag();
                if (active.getId() == 0 && tag != null && tag.startsWith(TAG + prefix)
                        && owner.equals(active.getNotification().extras.getString(OWNER))
                        && validId(tag.substring((TAG + prefix).length()))) manager.cancel(tag, 0);
            }
        }
        if (!retired.commit()) throw new IOException("Native notification owner retirement could not be saved");
    }

    private static boolean validOwner(String value) { return value != null && value.matches("[a-f0-9]{64}"); }
    private static boolean validId(String value) { return value != null && value.matches("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"); }

    public static void syncDirectory(Path directory) throws IOException {
        FileDescriptor descriptor = null;
        try { descriptor = Os.open(directory.toString(), OsConstants.O_RDONLY, 0); Os.fsync(descriptor); }
        catch (android.system.ErrnoException error) { throw new IOException("Native notification directory could not be synced", error); }
        finally { if (descriptor != null) try { Os.close(descriptor); } catch (android.system.ErrnoException error) { throw new IOException("Native notification directory could not be closed", error); } }
    }
}
