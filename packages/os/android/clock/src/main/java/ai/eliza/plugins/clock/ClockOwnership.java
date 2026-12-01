package ai.eliza.plugins.clock;

import android.content.Context;
import android.content.pm.PackageManager;
import android.util.Base64;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Collection;
import java.util.Set;
import org.json.JSONArray;

public interface ClockOwnership {
    String META_DATA = "ai.eliza.plugins.clock.OWNERSHIP";

    ClockOwnership NONE = new ClockOwnership() {
        @Override public Set<String> adopted(Context context, Collection<String> identities) { return Set.of(); }
        @Override public void claim(Context context, JSONArray known, Collection<String> active) {}
    };

    Set<String> adopted(Context context, Collection<String> identities) throws Exception;

    void claim(Context context, JSONArray known, Collection<String> active) throws Exception;

    static String identity(String kind, String remoteId) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest((kind + ":" + remoteId).getBytes(StandardCharsets.UTF_8));
            return Base64.encodeToString(digest, Base64.NO_WRAP | Base64.URL_SAFE | Base64.NO_PADDING);
        } catch (NoSuchAlgorithmException impossible) { throw new AssertionError(impossible); }
    }

    static ClockOwnership of(Context context) {
        try {
            var info = context.getPackageManager().getApplicationInfo(context.getPackageName(), PackageManager.GET_META_DATA);
            String name = info.metaData == null ? null : info.metaData.getString(META_DATA);
            if (name == null) return NONE;
            return Class.forName(name).asSubclass(ClockOwnership.class).getDeclaredConstructor().newInstance();
        } catch (ReflectiveOperationException | PackageManager.NameNotFoundException misdeclared) {
            throw new IllegalStateException("Clock ownership is declared but cannot be made", misdeclared);
        }
    }
}
