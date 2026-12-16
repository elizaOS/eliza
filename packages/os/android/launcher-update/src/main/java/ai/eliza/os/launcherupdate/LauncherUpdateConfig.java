// spec/os/launcherUpdate/index.md, "Story: Read the update channel"
package ai.eliza.os.launcherupdate;

import android.content.Context;
import java.io.IOException;
import java.util.Collection;
import java.util.Collections;
import java.util.HashSet;
import java.util.Locale;
import java.util.Objects;
import java.util.Set;

public final class LauncherUpdateConfig {
  public interface ActivityGuard {
    boolean isInCall(Context context);
    boolean isCapturing(Context context);
  }

  public interface RuntimeHoldPort {
    void holdForUpdate(Context context, long versionCode, String sha256) throws IOException;
    boolean awaitHeld(Context context, long versionCode, String sha256, long timeoutMs) throws IOException, InterruptedException;
    void releaseUpdate(Context context, long installedCode, String installedDigest, boolean attemptEnded) throws IOException;
  }

  public static final ActivityGuard DEFAULT_ACTIVITY_GUARD = new ActivityGuard() {
    @Override public boolean isInCall(Context context) { return false; }
    @Override public boolean isCapturing(Context context) { return false; }
  };

  public static final RuntimeHoldPort NOOP_RUNTIME_HOLD = new RuntimeHoldPort() {
    @Override public void holdForUpdate(Context context, long versionCode, String sha256) {}
    @Override public boolean awaitHeld(Context context, long versionCode, String sha256, long timeoutMs) { return true; }
    @Override public void releaseUpdate(Context context, long installedCode, String installedDigest, boolean attemptEnded) {}
  };

  private final String manifestUrl;
  private final Set<String> allowedHosts;
  private final String releaseSchema;
  private final String indexSchema;
  private final String variant;
  private final String pinnedSignerSha256;
  private final String requiredArchivePermission;
  private final boolean debugBuild;
  private final boolean allowCleartextLoopbackInDebug;
  private final long currentVersionCode;
  private final String readyEventName;
  private final String settledEventName;
  private final String debugPrefsName;
  private final String bindingScheme;
  private final ActivityGuard activityGuard;
  private final RuntimeHoldPort runtimeHold;

  private LauncherUpdateConfig(Builder b) {
    this.manifestUrl = Objects.requireNonNull(b.manifestUrl, "manifestUrl");
    this.allowedHosts = Collections.unmodifiableSet(new HashSet<>(b.allowedHosts));
    this.releaseSchema = Objects.requireNonNull(b.releaseSchema, "releaseSchema");
    this.indexSchema = Objects.requireNonNull(b.indexSchema, "indexSchema");
    this.variant = Objects.requireNonNull(b.variant, "variant");
    if (b.pinnedSignerSha256 != null && !LauncherUpdateUtil.isSha256Hex(b.pinnedSignerSha256)) {
      throw new IllegalArgumentException("pinnedSignerSha256 must be 64 lowercase hex characters");
    }
    this.pinnedSignerSha256 = b.pinnedSignerSha256;
    this.requiredArchivePermission = b.requiredArchivePermission;
    this.debugBuild = b.debugBuild;
    this.allowCleartextLoopbackInDebug = b.debugBuild && b.allowCleartextLoopbackInDebug;
    this.currentVersionCode = b.currentVersionCode;
    this.readyEventName = Objects.requireNonNull(b.readyEventName, "readyEventName");
    this.settledEventName = Objects.requireNonNull(b.settledEventName, "settledEventName");
    this.debugPrefsName = Objects.requireNonNull(b.debugPrefsName, "debugPrefsName");
    if (!b.bindingScheme.matches("[a-z][a-z0-9+.-]{1,31}")) {
      throw new IllegalArgumentException("Invalid bindingScheme");
    }
    this.bindingScheme = b.bindingScheme;
    this.activityGuard = b.activityGuard == null ? DEFAULT_ACTIVITY_GUARD : b.activityGuard;
    this.runtimeHold = b.runtimeHold == null ? NOOP_RUNTIME_HOLD : b.runtimeHold;
  }

  public String manifestUrl() { return manifestUrl; }
  public Set<String> allowedHosts() { return allowedHosts; }
  public String releaseSchema() { return releaseSchema; }
  public String indexSchema() { return indexSchema; }
  public String variant() { return variant; }
  public String pinnedSignerSha256() { return pinnedSignerSha256; }
  public String requiredArchivePermission() { return requiredArchivePermission; }
  public boolean debugBuild() { return debugBuild; }
  public boolean allowCleartextLoopbackInDebug() { return allowCleartextLoopbackInDebug; }
  public long currentVersionCode() { return currentVersionCode; }
  public String readyEventName() { return readyEventName; }
  public String settledEventName() { return settledEventName; }
  public String debugPrefsName() { return debugPrefsName; }
  public String bindingScheme() { return bindingScheme; }
  public ActivityGuard activityGuard() { return activityGuard; }
  public RuntimeHoldPort runtimeHold() { return runtimeHold; }

  public static Builder builder(String manifestUrl) {
    return new Builder(manifestUrl);
  }

  public static final class Builder {
    private final String manifestUrl;
    private final Set<String> allowedHosts = new HashSet<>();
    private String releaseSchema = "eliza-update/v1";
    private String indexSchema = "eliza-update/index-v1";
    private String variant = "launcher";
    private String pinnedSignerSha256;
    private String requiredArchivePermission;
    private boolean debugBuild;
    private boolean allowCleartextLoopbackInDebug;
    private long currentVersionCode;
    private String readyEventName = "launcherUpdateReady";
    private String settledEventName = "launcherUpdateSettled";
    private String debugPrefsName = "eliza-debug-update";
    private String bindingScheme = "eliza-update";
    private ActivityGuard activityGuard;
    private RuntimeHoldPort runtimeHold;

    private Builder(String manifestUrl) {
      this.manifestUrl = Objects.requireNonNull(manifestUrl, "manifestUrl");
    }

    public Builder allowedHosts(Collection<String> hosts) {
      this.allowedHosts.clear();
      if (hosts != null) {
        for (String host : hosts) {
          if (host != null && !host.isBlank()) this.allowedHosts.add(host.trim().toLowerCase(Locale.ROOT));
        }
      }
      return this;
    }

    public Builder releaseSchema(String value) { this.releaseSchema = value; return this; }
    public Builder indexSchema(String value) { this.indexSchema = value; return this; }
    public Builder variant(String value) { this.variant = value; return this; }
    public Builder pinnedSignerSha256(String value) { this.pinnedSignerSha256 = value; return this; }
    public Builder requiredArchivePermission(String value) { this.requiredArchivePermission = value; return this; }
    public Builder debugBuild(boolean value) { this.debugBuild = value; return this; }
    public Builder allowCleartextLoopbackInDebug(boolean value) { this.allowCleartextLoopbackInDebug = value; return this; }
    public Builder currentVersionCode(long value) { this.currentVersionCode = value; return this; }
    public Builder readyEventName(String value) { this.readyEventName = value; return this; }
    public Builder settledEventName(String value) { this.settledEventName = value; return this; }
    public Builder debugPrefsName(String value) { this.debugPrefsName = value; return this; }
    public Builder bindingScheme(String value) { this.bindingScheme = value; return this; }
    public Builder activityGuard(ActivityGuard value) { this.activityGuard = value; return this; }
    public Builder runtimeHold(RuntimeHoldPort value) { this.runtimeHold = value; return this; }

    public LauncherUpdateConfig build() {
      return new LauncherUpdateConfig(this);
    }
  }
}
