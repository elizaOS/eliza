// spec/os/launcherUpdate/index.md, "Story: Check for updates"; spec/os/launcherUpdate/index.md, "Story: Install an update"; spec/os/launcherUpdate/page.md, "Story: Save my work before the launcher updates"
package ai.eliza.os.launcherupdate;

import ai.eliza.os.launcherupdate.LauncherUpdatePolicy.BackgroundEnv;
import ai.eliza.os.launcherupdate.LauncherUpdatePolicy.BridgeHandle;
import ai.eliza.os.launcherupdate.LauncherUpdatePolicy.FailureQuarantine;
import ai.eliza.os.launcherupdate.LauncherUpdatePolicy.InsufficientStorageException;
import ai.eliza.os.launcherupdate.LauncherUpdatePolicy.ResumableStaging;
import ai.eliza.os.launcherupdate.LauncherUpdatePolicy.UpdateBarrier;
import ai.eliza.os.launcherupdate.LauncherUpdatePolicy.UpdateMismatch;
import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.IntentSender;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.content.pm.SigningInfo;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.os.SystemClock;
import android.os.UserManager;
import android.provider.Settings;
import androidx.core.content.ContextCompat;
import androidx.core.content.IntentCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.FutureTask;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.SynchronousQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONObject;
import org.json.JSONTokener;

public final class LauncherUpdateCoordinator {
  private static final String STAGE_DIR_NAME = "ota-stage";
  private static final String QUARANTINE_FILE_NAME = "launcher-update-failures.json";
  private static final int UPDATE_MANIFEST_RECHECK_MILLIS = 10_000;

  public enum BackgroundOutcome {
    UP_TO_DATE,
    COMMITTED,
    CACHED_NEEDS_FOREGROUND,
    SKIPPED_QUARANTINED,
    DEFERRED_RETRYABLE
  }

  public interface BridgeClient extends BridgeHandle {
    void notifyListeners(String event, JSObject data);
    Activity activity();
    boolean isDestroyed();
    boolean inFront();
    boolean automaticUpdateReady();
    void openInstallSourceSettings(PluginCall call, JSObject result);
  }

  private static final class UpdateOfferUnavailable extends IOException {
    final String status, manifest;
    UpdateOfferUnavailable(String status, String manifest) { this.status = status; this.manifest = manifest; }
  }

  private static final class UpdateInstallPermissionRequired extends IOException {}
  private static final class ArchiveValidationException extends IOException {
    ArchiveValidationException(String message) { super(message); }
  }

  private static final class BackgroundDeferred extends IOException {
    final BackgroundOutcome outcome;
    BackgroundDeferred(BackgroundOutcome outcome) { this.outcome = outcome; }
  }

  public record ParsedOffer(String apkUrl, String sha256, long sizeBytes, long versionCode) {}

  private static final UpdateBarrier<BridgeClient> BARRIER = new UpdateBarrier<>();
  private static final ExecutorService OFFER_READER = new ThreadPoolExecutor(
    0, 1, 15, TimeUnit.SECONDS, new SynchronousQueue<>(), work -> {
      Thread thread = new Thread(work, "ElizaUpdateOffer");
      thread.setDaemon(true);
      return thread;
    });

  private static volatile LauncherUpdateCoordinator instance;

  public static String updateStatusAction(Context context) {
    return context.getPackageName() + ".ELIZA_UPDATE_STATUS";
  }

  public static LauncherUpdateCoordinator configure(Context context, LauncherUpdateConfig config) {
    Objects.requireNonNull(context, "context");
    Objects.requireNonNull(config, "config");
    synchronized (LauncherUpdateCoordinator.class) {
      if (instance == null) {
        instance = new LauncherUpdateCoordinator(context.getApplicationContext(), config);
      }
      return instance;
    }
  }

  public static LauncherUpdateCoordinator getIfConfigured() {
    return instance;
  }

  public static void configureOnBoot(Context base, LauncherUpdateConfig config) {
    UpdatePause.configure(base, config);
  }

  static void recordHardInstallFailure(Context context, long versionCode, String sha256) {
    try {
      LauncherUpdateCoordinator current = instance;
      if (current != null) current.quarantine().recordFailure(versionCode, sha256);
    } catch (Exception ignored) {}
  }

  public static boolean selfUpdateAdmitted(Context context) {
    return LauncherSelfUpdateAuthority.selfUpdateAdmitted(context);
  }

  public static String automaticUpdateStatus(Context context) {
    if (Build.VERSION.SDK_INT < 31) return "unsupported";
    if (!selfUpdateAdmitted(context)) return "permission-required";
    return SystemClock.uptimeMillis() <= 30_000L ? "starting" : "supported";
  }

  public static String appSigner(Context context) throws Exception {
    return signingRoot(context.getPackageManager()
      .getPackageInfo(context.getPackageName(), PackageManager.GET_SIGNING_CERTIFICATES).signingInfo);
  }

  private static String signingRoot(SigningInfo signing) {
    if (signing == null || signing.hasMultipleSigners()) return null;
    android.content.pm.Signature[] history = signing.getSigningCertificateHistory();
    return history == null || history.length == 0 || history[0] == null
      ? null : LauncherUpdateUtil.sha256Hex(history[0].toByteArray());
  }

  static long installedVersionCode(Context context, LauncherUpdateConfig config) {
    if (config.currentVersionCode() > 0) return config.currentVersionCode();
    try {
      return context.getPackageManager().getPackageInfo(context.getPackageName(), 0).getLongVersionCode();
    } catch (Exception unavailable) {
      return 0;
    }
  }

  private static boolean submit(ExecutorService worker, Runnable task, Runnable onReject) {
    try {
      worker.execute(task);
      return true;
    } catch (RejectedExecutionException rejected) {
      if (onReject != null) onReject.run();
      return false;
    }
  }

  static final class UpdatePause {
    static volatile RuntimeUpdatePause journal;
    static volatile Context context;
    static volatile LauncherUpdateConfig config;
    static volatile String executingApk;
    static volatile String liveOwner;
    static volatile long heldCode = -1;
    static volatile String heldDigest;

    static void configure(Context base, LauncherUpdateConfig cfg) {
      Context application = base.getApplicationContext();
      context = application != null ? application : base;
      config = cfg;
      executingApk = base.getApplicationInfo().sourceDir;
      RuntimeUpdatePause.configureStartAdmission(() -> {
        try { return BARRIER.currentActivation() == null && store(context).read() == null; }
        catch (Exception unavailable) { return false; }
      });
      try { reconcile(); }
      catch (Exception unavailable) {}
    }

    static RuntimeUpdatePause store(Context ctx) throws Exception {
      if (journal == null) {
        synchronized (UpdatePause.class) {
          if (journal == null) {
            journal = new RuntimeUpdatePause(new File(ctx.getNoBackupFilesDir(), "app-update-pause").toPath());
          }
        }
      }
      return journal;
    }

    static String digest(String path) throws Exception {
      MessageDigest digest = LauncherUpdateUtil.sha256();
      try (InputStream in = new FileInputStream(path)) {
        byte[] bytes = new byte[65536];
        for (int n; (n = in.read(bytes)) != -1; ) digest.update(bytes, 0, n);
      }
      return LauncherUpdateUtil.hex(digest.digest());
    }

    static void acquire(String id, int session, long version, String sha, int boot) throws Exception {
      long currentCode = installedVersionCode(context, config);
      store(context).acquire(new RuntimeUpdatePause.Record(
        id, session, boot, currentCode, digest(executingApk), version, sha, appSigner(context), false));
      liveOwner = id;
    }

    static void stop(long version, String sha) throws Exception {
      heldCode = version;
      heldDigest = sha;
      LauncherUpdateConfig.RuntimeHoldPort hold = config.runtimeHold();
      try {
        hold.holdForUpdate(context, version, sha);
        if (!hold.awaitHeld(context, version, sha, 20_000)) {
          throw new IOException("Update shutdown unconfirmed");
        }
      } catch (Exception failed) {
        try {
          hold.releaseUpdate(context, installedVersionCode(context, config), digest(executingApk), true);
        } catch (Exception ignored) {}
        heldCode = -1;
        heldDigest = null;
        throw failed;
      }
    }

    static void committing(String id) throws Exception { store(context).committing(id); }

    static boolean binds(Context ctx, LauncherUpdateConfig cfg, RuntimeUpdatePause.Record record, PackageInstaller.SessionInfo session) {
      String expected = cfg.bindingScheme() + "://" + ctx.getPackageName() + "/" + record.targetCode
        + "/" + record.targetDigest + "/" + record.signer + "/" + record.boot + "/intent";
      return session != null && (expected.equals(String.valueOf(session.getReferrerUri()))
        || (expected + "/automatic").equals(String.valueOf(session.getReferrerUri())));
    }

    static synchronized RuntimeUpdatePause.Record reconcile() throws Exception {
      if (context == null || config == null) return null;
      var record = store(context).read();
      if (record == null || record.id.equals(liveOwner)) return null;
      PackageInstaller installer = context.getPackageManager().getPackageInstaller();
      PackageInstaller.SessionInfo session = installer.getSessionInfo(record.session);
      var observation = RuntimeUpdatePause.Session.PENDING;
      if (session == null) observation = RuntimeUpdatePause.Session.ABSENT;
      else {
        int boot = Settings.Global.getInt(context.getContentResolver(), Settings.Global.BOOT_COUNT);
        boolean uncommitted = binds(context, config, record, session) && !session.isSealed()
          && (!record.committing || record.boot != boot
            || "REL".equals(Build.VERSION.CODENAME)
              && (Build.VERSION.SDK_INT <= 30 || Build.VERSION.SDK_INT >= 33 && Build.VERSION.SDK_INT <= 37)
              && session.getProgress() == 0f);
        if (uncommitted) observation = RuntimeUpdatePause.Session.PROVEN_UNCOMMITTED;
      }
      long currentCode = installedVersionCode(context, config);
      if (observation == RuntimeUpdatePause.Session.PENDING && currentCode != record.targetCode) return null;
      if (heldCode >= 0 && !config.runtimeHold().awaitHeld(context, heldCode, heldDigest, 0)) return null;
      var installed = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
      if (!record.signer.equals(appSigner(context))) return null;
      if (!store(context).reconcile(record.id, installed.getLongVersionCode(), digest(context.getApplicationInfo().sourceDir),
        currentCode, digest(executingApk), observation, false)) {
        return null;
      }
      config.runtimeHold().releaseUpdate(context, installed.getLongVersionCode(),
        digest(context.getApplicationInfo().sourceDir), true);
      heldCode = -1;
      heldDigest = null;
      return record;
    }
  }

  private final Context context;
  private final LauncherUpdateConfig config;
  private final Pattern bindingPattern;
  private final FailureQuarantine failureQuarantine;
  private final ExecutorService checkWorker = Executors.newSingleThreadExecutor();
  private final ExecutorService installWorker = Executors.newSingleThreadExecutor();
  private final AtomicBoolean updating = new AtomicBoolean();
  private final AtomicInteger updatesCommitted = new AtomicInteger();

  private final Object uiLock = new Object();
  private int updateSession;
  private Intent updateConfirm;
  private boolean updateReceiptRequired;
  private boolean updateDue;
  private boolean updateOpen;
  private boolean updateAutomatic;
  private long updateAsked;
  private BridgeClient updateOwner;

  private volatile BridgeClient activeForegroundOwner;
  private volatile Thread activeForegroundThread;
  private volatile HttpURLConnection activeForegroundConnection;
  private volatile Thread activeBackgroundThread;
  private volatile HttpURLConnection activeBackgroundConnection;

  private final BroadcastReceiver statusReceiver = new BroadcastReceiver() {
    @Override public void onReceive(Context ctx, Intent intent) {
      onStatusBroadcast(intent);
    }
  };

  private LauncherUpdateCoordinator(Context applicationContext, LauncherUpdateConfig config) {
    this.context = applicationContext;
    this.config = config;
    this.bindingPattern = LauncherUpdatePolicy.bindingPattern(config.bindingScheme());
    this.failureQuarantine = new FailureQuarantine(
      new File(applicationContext.getNoBackupFilesDir(), QUARANTINE_FILE_NAME).toPath());
    if (UpdatePause.context == null) UpdatePause.configure(applicationContext, config);
    ContextCompat.registerReceiver(applicationContext, statusReceiver,
      new IntentFilter(updateStatusAction(applicationContext)), ContextCompat.RECEIVER_NOT_EXPORTED);
  }

  public LauncherUpdateConfig config() { return config; }

  private Path stageDir() {
    return new File(context.getNoBackupFilesDir(), STAGE_DIR_NAME).toPath();
  }

  private FailureQuarantine quarantine() { return failureQuarantine; }

  private BackgroundEnv readBackgroundEnv(int targetSdk) {
    boolean sdk31Plus = Build.VERSION.SDK_INT >= 31;
    boolean booted30s = SystemClock.uptimeMillis() > 30_000L;
    boolean unlocked = isUserUnlocked(context);
    PowerManager power = context.getSystemService(PowerManager.class);
    boolean screenOff = power != null && !power.isInteractive();
    AudioManager audio = context.getSystemService(AudioManager.class);
    boolean audioQuiet = audio != null && audio.getMode() == AudioManager.MODE_NORMAL && !audio.isMusicActive();
    boolean inCall = config.activityGuard().isInCall(context);
    boolean capturing = config.activityGuard().isCapturing(context);
    boolean silentEligible = LauncherSelfUpdateAuthority.mayRequest(context, targetSdk);
    return new BackgroundEnv(sdk31Plus, booted30s, unlocked, screenOff, audioQuiet, inCall, capturing, silentEligible);
  }

  private static boolean isUserUnlocked(Context context) {
    try {
      UserManager users = context.getSystemService(UserManager.class);
      return users != null && users.isUserUnlocked();
    } catch (RuntimeException unavailable) {
      return false;
    }
  }

  private static JSObject preparationPayload(UpdateBarrier.Preparation<BridgeClient> pending, String bridgeId) {
    return new JSObject()
      .put("activationId", pending.id)
      .put("bridgeId", bridgeId)
      .put("automatic", pending.automatic)
      .put("phase", pending.sealed ? "paused" : "preparing");
  }

  public void registerBridge(BridgeClient bridge) {
    UpdateBarrier.Preparation<BridgeClient> pending = BARRIER.register(bridge);
    if (pending != null) bridge.notifyListeners(config.readyEventName(), preparationPayload(pending, bridge.bridgeId()));
    submit(installWorker, this::reconcileUpdate, () -> {});
  }

  public void documentChanged(BridgeClient bridge) { BARRIER.documentChanged(bridge); }

  public void retireBridge(BridgeClient bridge) {
    BARRIER.retire(bridge);
    if (activeForegroundOwner == bridge) {
      Thread worker = activeForegroundThread;
      if (worker != null) worker.interrupt();
      disconnectAsync(activeForegroundConnection);
      activeForegroundConnection = null;
    }
    synchronized (uiLock) {
      if (updateOwner == bridge) {
        updateOwner = null;
        updateDue = false;
        updateOpen = false;
      }
    }
  }

  public void onBridgeResume(BridgeClient bridge) {
    submit(installWorker, this::reconcileUpdate, () -> {});
    boolean due, automatic;
    int session;
    Intent confirm;
    synchronized (uiLock) {
      if (updateOwner != bridge) return;
      if (updateOpen) {
        updateOpen = false;
        updateAsked = System.nanoTime();
      }
      due = updateDue;
      automatic = updateAutomatic;
      session = updateSession;
      confirm = updateConfirm;
    }
    if (due && confirm != null) {
      try {
        if (pastConfirmation(context.getPackageManager().getPackageInstaller().getSessionInfo(session), confirm)) {
          synchronized (uiLock) {
            if (updateOwner == bridge && updateSession == session && updateConfirm == confirm) updateDue = false;
          }
        }
      } catch (RuntimeException unanswered) {}
    }
    if (!automatic) confirmUpdate(bridge);
  }

  public void activateUpdate(BridgeClient bridge, PluginCall call) {
    Object ready = call.getData().opt("ready");
    Object resumeEligible = call.getData().opt("resumeEligible");
    if (!(ready instanceof Boolean) || (resumeEligible != null && !(resumeEligible instanceof Boolean))) {
      call.reject("Update preparation changed");
      return;
    }
    boolean accepted = BARRIER.acknowledge(
      bridge, call.getString("activationId"), call.getString("bridgeId"), (Boolean) ready, (Boolean) resumeEligible);
    if (!accepted) {
      call.reject("Update preparation changed");
      return;
    }
    call.resolve();
  }

  public void updateState(BridgeClient bridge, ExecutorService worker, PluginCall call) {
    submit(worker, () -> {
      if (BARRIER.currentActivation() == null) reconcileUpdate();
      try { call.resolve(readUpdateState(bridge)); }
      catch (Exception unavailable) { call.reject("Update status unavailable"); }
    }, () -> call.reject("Update status unavailable"));
  }

  public JSObject checkForUpdateHeadless() throws Exception {
    reconcileUpdate();
    String url = LauncherUpdateEndpoint.manifestUrl(context, config);
    HttpURLConnection connection = LauncherUpdatePolicy.openUpdateConnection(
      url, config.allowedHosts(), config.allowCleartextLoopbackInDebug(), 20_000, 60_000, true, 0, 0, null, null);
    byte[] manifest = LauncherUpdatePolicy.readUpdateManifest(connection, 0);
    return manifest == null ? new JSObject() : new JSObject()
      .put("manifest", new String(manifest, StandardCharsets.UTF_8))
      .put("manifestSha256", LauncherUpdateUtil.sha256Hex(manifest));
  }

  public void checkForUpdate(PluginCall call) {
    submit(checkWorker, () -> {
      try { call.resolve(checkForUpdateHeadless()); }
      catch (Exception unavailable) { call.reject("Update unavailable"); }
    }, () -> call.reject("Update unavailable"));
  }

  public void continueUpdate(BridgeClient bridge, PluginCall call) {
    submit(installWorker, () -> {
      if (!updating.compareAndSet(false, true)) { call.resolve(); return; }
      try {
        var record = UpdatePause.store(context).read();
        if (record == null || !record.committing || !record.id.equals(call.getString("activationId"))
          || !bridge.bridgeId().equals(call.getString("bridgeId"))
          || record.boot != updateBoot() || !record.signer.equals(appSigner(context))) {
          throw new IOException("Update confirmation unavailable");
        }
        var pending = context.getPackageManager().getPackageInstaller().getSessionInfo(record.session);
        if (!UpdatePause.binds(context, config, record, pending)) throw new IOException("Update confirmation unavailable");
        throwIfDestroyed(bridge);
        reopenUpdateConfirmation(bridge, pending);
        call.resolve();
      } catch (Exception unavailable) {
        call.reject("Update confirmation unavailable");
      } finally {
        updating.set(false);
      }
    }, () -> call.reject("Update confirmation unavailable"));
  }

  public void installUpdate(BridgeClient bridge, PluginCall call) {
    Object automaticValue = call.getData().opt("automatic");
    if (automaticValue != null && !(automaticValue instanceof Boolean)) {
      call.reject("Update request is invalid");
      return;
    }
    final boolean automatic = Boolean.TRUE.equals(automaticValue);
    if (automatic) {
      String status = automaticUpdateStatus(context);
      if (!"supported".equals(status)) {
        call.resolve(new JSObject().put("status", status));
        return;
      }
    }
    if (!selfUpdateAdmitted(context)) {
      if (automatic) {
        call.resolve(new JSObject().put("status", "permission-required"));
        return;
      }
      bridge.openInstallSourceSettings(call, new JSObject().put("status", "permission-required"));
      return;
    }
    final String manifestSha256 = call.getString("manifestSha256");
    if (manifestSha256 != null && !LauncherUpdateUtil.isSha256Hex(manifestSha256)) {
      call.resolve(new JSObject().put("status", "offer-unavailable"));
      return;
    }
    if (automatic && manifestSha256 == null) {
      call.resolve(new JSObject().put("status", "offer-unavailable"));
      return;
    }
    final String apkUrl = call.getString("apkUrl");
    final String sha256 = call.getString("sha256");
    final long size = call.getData().optLong("sizeBytes");
    final long versionCode = call.getData().optLong("versionCode");
    final long currentVersion = installedVersionCode(context, config);
    if (apkUrl == null || !LauncherUpdateUtil.isSha256Hex(sha256)
      || size <= 0 || size > LauncherUpdatePolicy.UPDATE_MAX_BYTES || versionCode <= currentVersion) {
      call.reject("Update request is invalid");
      return;
    }
    try {
      LauncherUpdatePolicy.requireUpdateUri(apkUrl, config.allowedHosts(), config.allowCleartextLoopbackInDebug());
    } catch (IOException invalid) {
      call.reject("Update request is invalid");
      return;
    }

    final int seen = updatesCommitted.get();
    submit(installWorker, () -> {
      if (!updating.compareAndSet(false, true)) { call.resolve(); return; }
      if (updatesCommitted.get() != seen) { updating.set(false); call.resolve(); return; }
      activeForegroundOwner = bridge;
      activeForegroundThread = Thread.currentThread();
      UpdateBarrier.Preparation<BridgeClient> preparation = null;
      boolean pauseOwned = false;
      try {
        try {
          reconcileUpdate();
          if (!automatic) {
            try { quarantine().clear(); }
            catch (IOException ignored) {}
          }
          PackageInstaller installer = context.getPackageManager().getPackageInstaller();
          PackageInstaller.SessionInfo pending = findPendingSession(installer);
          if (pending != null) {
            throwIfDestroyed(bridge);
            if (!automatic) reopenUpdateConfirmation(bridge, pending);
          } else {
            if (UpdatePause.store(context).read() != null) throw new IOException("Update outcome is pending");
            String signer = resolvedSigner();
            if (signer == null) throw new IOException("Update does not match this installation");
            if (automatic && !bridge.automaticUpdateReady()) throw new IOException("Automatic update deferred");
            requireCurrentUpdateOffer(manifestSha256, apkUrl, sha256, size, versionCode, signer);
            long deadline = System.nanoTime() + LauncherUpdatePolicy.UPDATE_DEADLINE_NANOS;
            ResumableStaging.StageResult staged = ResumableStaging.stageVerified(
              stageDir(), apkUrl, size, sha256, deadline,
              () -> stageDir().toFile().getUsableSpace(),
              (url, rangeStart) -> LauncherUpdatePolicy.openUpdateConnection(
                url, config.allowedHosts(), config.allowCleartextLoopbackInDebug(), 20_000, 60_000, false, rangeStart, deadline,
                conn -> activeForegroundConnection = conn, null),
              () -> checkForegroundNotDestroyed(bridge));
            validateArchive(staged.apk(), versionCode, signer);
            throwIfDestroyed(bridge);
            String binding = sessionBinding(versionCode, sha256, signer, automatic);
            if (!bindingPattern.matcher(binding).matches()) throw new IOException("Update not admitted");
            PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
            params.setAppPackageName(context.getPackageName());
            params.setSize(size);
            params.setReferrerUri(Uri.parse(binding));
            if (automatic && Build.VERSION.SDK_INT >= 31) {
              params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);
            }
            int sessionId = installer.createSession(params);
            boolean commitAttempted = false;
            try (PackageInstaller.Session session = installer.openSession(sessionId)) {
              try (OutputStream out = session.openWrite("base.apk", 0, size)) {
                Files.copy(staged.apk(), out);
                session.fsync(out);
              }
              throwIfDestroyed(bridge);
              if (automatic && !bridge.automaticUpdateReady()) throw new IOException("Automatic update deferred");
              var started = BARRIER.begin(bridge, automatic);
              preparation = started.preparation();
              for (BridgeClient participant : started.participants()) {
                participant.notifyListeners(config.readyEventName(), preparationPayload(preparation, participant.bridgeId()));
              }
              if (!Boolean.TRUE.equals(preparation.ready.get(30, TimeUnit.SECONDS))) {
                throw new IOException("Update preparation refused");
              }
              BARRIER.seal(preparation);
              throwIfDestroyed(bridge);
              UpdatePause.acquire(preparation.id, sessionId, versionCode, sha256, updateBoot());
              pauseOwned = true;
              UpdatePause.stop(versionCode, sha256);
              throwIfDestroyed(bridge);
              if (automatic && !bridge.automaticUpdateReady()) throw new IOException("Automatic update deferred");
              requireCurrentUpdateOffer(manifestSha256, apkUrl, sha256, size, versionCode, signer);
              throwIfDestroyed(bridge);
              if (automatic) {
                if (!bridge.automaticUpdateReady()) throw new IOException("Automatic update deferred");
                if (!selfUpdateAdmitted(context)) throw new UpdateInstallPermissionRequired();
              }
              UpdatePause.committing(preparation.id);
              IntentSender status = UpdateStatusReceiver.sender(context, config, preparation.id, sessionId);
              synchronized (uiLock) {
                updateAutomatic = automatic;
                updateOwner = Thread.currentThread().isInterrupted() || bridge.isDestroyed() ? null : bridge;
                updateSession = sessionId;
                updateConfirm = null;
                updateReceiptRequired = false;
                updateDue = false;
                updateOpen = false;
                updateAsked = System.nanoTime();
              }
              session.commit(status);
              commitAttempted = true;
              updatesCommitted.incrementAndGet();
            } catch (Exception failed) {
              if (!commitAttempted) {
                try { installer.abandonSession(sessionId); }
                catch (RuntimeException cleanup) { failed.addSuppressed(cleanup); }
              }
              throw failed;
            }
          }
        } finally {
          finishPreparation(preparation, pauseOwned);
          activeForegroundOwner = null;
          activeForegroundThread = null;
          activeForegroundConnection = null;
          updating.set(false);
        }
        call.resolve();
      } catch (UpdateOfferUnavailable unavailable) {
        JSObject result = new JSObject().put("status", unavailable.status);
        if (unavailable.manifest != null) result.put("manifest", unavailable.manifest);
        call.resolve(result);
      } catch (UpdateInstallPermissionRequired revoked) {
        call.resolve(new JSObject().put("status", "permission-required"));
      } catch (Exception unavailable) {
        call.reject("Update unavailable");
      }
    }, () -> call.reject("Update unavailable"));
  }

  public BackgroundOutcome runBackgroundCycle() {
    if (!isUserUnlocked(context)) return BackgroundOutcome.DEFERRED_RETRYABLE;
    if (!updating.compareAndSet(false, true)) return BackgroundOutcome.DEFERRED_RETRYABLE;
    activeBackgroundThread = Thread.currentThread();
    UpdateBarrier.Preparation<BridgeClient> preparation = null;
    boolean pauseOwned = false;
    try {
      reconcileUpdate();
      PackageInstaller installer = context.getPackageManager().getPackageInstaller();
      if (findPendingSession(installer) != null) return BackgroundOutcome.DEFERRED_RETRYABLE;
      if (UpdatePause.store(context).read() != null) return BackgroundOutcome.DEFERRED_RETRYABLE;

      String signer = resolvedSigner();
      if (signer == null) return BackgroundOutcome.DEFERRED_RETRYABLE;

      String manifestUrl = LauncherUpdateEndpoint.manifestUrl(context, config);
      HttpURLConnection connection = LauncherUpdatePolicy.openUpdateConnection(
        manifestUrl, config.allowedHosts(), config.allowCleartextLoopbackInDebug(), 20_000, 60_000, true, 0, 0,
        conn -> activeBackgroundConnection = conn, null);
      byte[] manifestBytes = LauncherUpdatePolicy.readUpdateManifest(connection, 0);
      if (manifestBytes == null) return BackgroundOutcome.UP_TO_DATE;
      String manifestSha256 = LauncherUpdateUtil.sha256Hex(manifestBytes);
      ParsedOffer offer = parseOfferForDevice(manifestBytes, signer);
      long currentVersion = installedVersionCode(context, config);
      if (offer == null || offer.versionCode() <= currentVersion) return BackgroundOutcome.UP_TO_DATE;

      FailureQuarantine quarantine = quarantine();
      if (quarantine.isQuarantined(offer.versionCode(), offer.sha256())) {
        return BackgroundOutcome.SKIPPED_QUARANTINED;
      }

      long deadline = System.nanoTime() + LauncherUpdatePolicy.UPDATE_DEADLINE_NANOS;
      final ResumableStaging.StageResult staged;
      try {
        staged = ResumableStaging.stageVerified(
          stageDir(), offer.apkUrl(), offer.sizeBytes(), offer.sha256(), deadline,
          () -> stageDir().toFile().getUsableSpace(),
          (url, rangeStart) -> LauncherUpdatePolicy.openUpdateConnection(
            url, config.allowedHosts(), config.allowCleartextLoopbackInDebug(), 20_000, 60_000, false, rangeStart, deadline,
            conn -> activeBackgroundConnection = conn, null),
          null);
      } catch (InsufficientStorageException lowSpace) {
        return BackgroundOutcome.DEFERRED_RETRYABLE;
      } catch (UpdateMismatch mismatch) {
        int count = quarantine.recordFailure(offer.versionCode(), offer.sha256());
        return LauncherUpdatePolicy.backgroundQuarantined(count)
          ? BackgroundOutcome.SKIPPED_QUARANTINED : BackgroundOutcome.DEFERRED_RETRYABLE;
      }

      final int targetSdk;
      try {
        targetSdk = validateArchive(staged.apk(), offer.versionCode(), signer);
      } catch (ArchiveValidationException badArchive) {
        int count = quarantine.recordFailure(offer.versionCode(), offer.sha256());
        return LauncherUpdatePolicy.backgroundQuarantined(count)
          ? BackgroundOutcome.SKIPPED_QUARANTINED : BackgroundOutcome.DEFERRED_RETRYABLE;
      }

      BackgroundOutcome gated = gateBackgroundCommit(targetSdk);
      if (gated != null) return gated;

      String binding = sessionBinding(offer.versionCode(), offer.sha256(), signer, true);
      if (!bindingPattern.matcher(binding).matches()) return BackgroundOutcome.DEFERRED_RETRYABLE;
      PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
      params.setAppPackageName(context.getPackageName());
      params.setSize(offer.sizeBytes());
      params.setReferrerUri(Uri.parse(binding));
      if (Build.VERSION.SDK_INT >= 31) {
        params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);
      }

      int sessionId = installer.createSession(params);
      boolean commitAttempted = false;
      try (PackageInstaller.Session session = installer.openSession(sessionId)) {
        try (OutputStream out = session.openWrite("base.apk", 0, offer.sizeBytes())) {
          Files.copy(staged.apk(), out);
          session.fsync(out);
        }
        BackgroundOutcome afterCopy = gateBackgroundCommit(targetSdk);
        if (afterCopy != null) throw new BackgroundDeferred(afterCopy);

        var started = BARRIER.begin(null, true);
        preparation = started.preparation();
        for (BridgeClient participant : started.participants()) {
          participant.notifyListeners(config.readyEventName(), preparationPayload(preparation, participant.bridgeId()));
        }
        if (!Boolean.TRUE.equals(preparation.ready.get(30, TimeUnit.SECONDS))) {
          throw new BackgroundDeferred(BackgroundOutcome.DEFERRED_RETRYABLE);
        }
        BARRIER.seal(preparation);

        BackgroundOutcome beforePause = gateBackgroundCommit(targetSdk);
        if (beforePause != null) throw new BackgroundDeferred(beforePause);
        UpdatePause.acquire(preparation.id, sessionId, offer.versionCode(), offer.sha256(), updateBoot());
        pauseOwned = true;
        BackgroundOutcome beforeStop = gateBackgroundCommit(targetSdk);
        if (beforeStop != null) throw new BackgroundDeferred(beforeStop);
        UpdatePause.stop(offer.versionCode(), offer.sha256());

        requireCurrentUpdateOffer(manifestSha256, offer.apkUrl(), offer.sha256(), offer.sizeBytes(), offer.versionCode(), signer);
        BackgroundOutcome beforeCommit = gateBackgroundCommit(targetSdk);
        if (beforeCommit != null) throw new BackgroundDeferred(beforeCommit);

        UpdatePause.committing(preparation.id);
        IntentSender status = UpdateStatusReceiver.sender(context, config, preparation.id, sessionId);
        synchronized (uiLock) {
          updateAutomatic = true;
          updateOwner = null;
          updateSession = sessionId;
          updateConfirm = null;
          updateReceiptRequired = false;
          updateDue = false;
          updateOpen = false;
          updateAsked = System.nanoTime();
        }
        session.commit(status);
        commitAttempted = true;
        updatesCommitted.incrementAndGet();
        return BackgroundOutcome.COMMITTED;
      } catch (BackgroundDeferred deferred) {
        if (!commitAttempted) {
          try { installer.abandonSession(sessionId); }
          catch (RuntimeException ignored) {}
        }
        return deferred.outcome;
      } catch (Exception failed) {
        if (!commitAttempted) {
          try { installer.abandonSession(sessionId); }
          catch (RuntimeException cleanup) { failed.addSuppressed(cleanup); }
        }
        throw failed;
      }
    } catch (UpdateOfferUnavailable changed) {
      return "offer-withdrawn".equals(changed.status) ? BackgroundOutcome.UP_TO_DATE : BackgroundOutcome.DEFERRED_RETRYABLE;
    } catch (Exception unavailable) {
      return BackgroundOutcome.DEFERRED_RETRYABLE;
    } finally {
      finishPreparation(preparation, pauseOwned);
      activeBackgroundThread = null;
      activeBackgroundConnection = null;
      updating.set(false);
    }
  }

  public void stopBackgroundCycle() {
    Thread worker = activeBackgroundThread;
    if (worker != null) worker.interrupt();
    disconnectAsync(activeBackgroundConnection);
    activeBackgroundConnection = null;
  }

  private String resolvedSigner() throws Exception {
    String actual = appSigner(context);
    if (actual == null) return null;
    if (config.pinnedSignerSha256() != null && !config.pinnedSignerSha256().equals(actual)) return null;
    return actual;
  }

  private BackgroundOutcome gateBackgroundCommit(int targetSdk) {
    BackgroundEnv env = readBackgroundEnv(targetSdk);
    if (LauncherUpdatePolicy.backgroundAdmitted(env)) return null;
    if (!env.silentEligible() || !env.sdk31Plus()) return BackgroundOutcome.CACHED_NEEDS_FOREGROUND;
    return BackgroundOutcome.DEFERRED_RETRYABLE;
  }

  private void finishPreparation(UpdateBarrier.Preparation<BridgeClient> preparation, boolean pauseOwned) {
    if (preparation == null) return;
    if (preparation.id.equals(UpdatePause.liveOwner)) UpdatePause.liveOwner = null;
    if (pauseOwned) {
      boolean settled = reconcileUpdate();
      try {
        if (!settled && UpdatePause.store(context).read() == null && UpdatePause.heldCode < 0) {
          settleUpdate(preparation.id, "failed");
        }
      } catch (Exception unknown) {}
    } else {
      settleUpdate(preparation.id, "failed");
    }
    BARRIER.clearActivationIf(preparation);
  }

  private int validateArchive(Path stagedApk, long versionCode, String signer) throws Exception {
    long currentVersion = installedVersionCode(context, config);
    PackageInfo archive = context.getPackageManager().getPackageArchiveInfo(
      stagedApk.toString(), PackageManager.GET_PERMISSIONS | PackageManager.GET_SIGNING_CERTIFICATES);
    if (archive == null || !context.getPackageName().equals(archive.packageName)
      || archive.getLongVersionCode() != versionCode || versionCode <= currentVersion) {
      Files.deleteIfExists(stagedApk);
      throw new ArchiveValidationException("Update does not match its manifest");
    }
    String requiredPerm = config.requiredArchivePermission();
    boolean hasPerm = requiredPerm == null || (archive.requestedPermissions != null
      && Arrays.asList(archive.requestedPermissions).contains(requiredPerm));
    if (!hasPerm || !signer.equals(signingRoot(archive.signingInfo))) {
      Files.deleteIfExists(stagedApk);
      throw new ArchiveValidationException("Update does not match this installation");
    }
    return archive.applicationInfo == null ? 0 : archive.applicationInfo.targetSdkVersion;
  }

  private String sessionBinding(long versionCode, String sha256, String signer, boolean automatic) throws Exception {
    return config.bindingScheme() + "://" + context.getPackageName() + "/" + versionCode + "/" + sha256
      + "/" + signer + "/" + updateBoot() + "/intent" + (automatic ? "/automatic" : "");
  }

  private PackageInstaller.SessionInfo findPendingSession(PackageInstaller installer) throws Exception {
    long installedCode = context.getPackageManager().getPackageInfo(context.getPackageName(), 0).getLongVersionCode();
    for (PackageInstaller.SessionInfo listed : installer.getMySessions()) {
      Matcher binding = updateBinding(listed);
      if (binding != null && !listed.isSealed()
        && (!binding.group(4).equals(String.valueOf(updateBoot()))
          || binding.group(5) != null && "REL".equals(Build.VERSION.CODENAME)
            && (Build.VERSION.SDK_INT <= 30 || Build.VERSION.SDK_INT >= 33 && Build.VERSION.SDK_INT <= 37)
            && listed.getProgress() == 0f)) {
        continue;
      }
      if (binding == null || Long.parseLong(binding.group(2)) > installedCode) return listed;
    }
    return null;
  }

  private Matcher updateBinding(PackageInstaller.SessionInfo session) throws Exception {
    Matcher binding = bindingPattern.matcher(String.valueOf(session.getReferrerUri()));
    return binding.matches() && context.getPackageName().equals(binding.group(1))
      && binding.group(3).equals(appSigner(context)) ? binding : null;
  }

  private int updateBoot() throws Settings.SettingNotFoundException {
    return Settings.Global.getInt(context.getContentResolver(), Settings.Global.BOOT_COUNT);
  }

  private boolean reconcileUpdate() {
    try {
      var settled = UpdatePause.reconcile();
      if (settled != null) {
        try { UpdateConfirmationReceipt.retire(context, settled); }
        catch (Exception unavailable) {}
        boolean installed = installedVersionCode(context, config) == settled.targetCode;
        if (installed) {
          ResumableStaging.pruneAll(stageDir());
          try { quarantine().clear(); }
          catch (IOException ignored) {}
        }
        settleUpdate(settled.id, installed ? "installed" : "canceled");
        return true;
      }
    } catch (Exception unavailable) {}
    return false;
  }

  private void settleUpdate(String id, String outcome) {
    BridgeClient confirming;
    synchronized (uiLock) { confirming = updateOwner; }
    List<BridgeClient> bridges = BARRIER.settle(id, outcome, confirming);
    if (bridges == null) return;
    for (BridgeClient bridge : bridges) {
      bridge.notifyListeners(config.settledEventName(), new JSObject().put("activationId", id).put("outcome", outcome));
    }
  }

  private JSObject readUpdateState(BridgeClient bridge) throws Exception {
    synchronized (BARRIER.lock()) {
      UpdateBarrier.Preparation<BridgeClient> pending = BARRIER.currentActivation();
      if (pending != null) return preparationPayload(pending, bridge.bridgeId()).put("pending", true);
      var record = UpdatePause.store(context).read();
      JSObject result = new JSObject().put("bridgeId", bridge.bridgeId()).put("pending", record != null);
      if (record != null) {
        Intent confirm;
        synchronized (uiLock) { confirm = record.session == updateSession ? updateConfirm : null; }
        boolean canContinue = false;
        if (record.committing && record.boot == updateBoot()) {
          var session = context.getPackageManager().getPackageInstaller().getSessionInfo(record.session);
          canContinue = confirm == null
            ? readUpdateConfirmation(record, session) != null
            : UpdatePause.binds(context, config, record, session) && !pastConfirmation(session, confirm);
        }
        result.put("activationId", record.id).put("phase", "paused").put("canContinue", canContinue);
      } else {
        result.put("idle", true);
        UpdateBarrier.Settled settled = BARRIER.settledSnapshot();
        if (settled != null) {
          result.put("activationId", settled.activationId())
            .put("outcome", settled.outcome())
            .put("resume", bridge.bridgeId().equals(settled.resumeBridge()));
        }
      }
      return result;
    }
  }

  void onStatusBroadcast(Intent intent) {
    int id = intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1);
    boolean needsOwner;
    synchronized (uiLock) { needsOwner = updateOwner == null; }
    if (needsOwner) {
      try {
        PackageInstaller.SessionInfo session = context.getPackageManager().getPackageInstaller().getSessionInfo(id);
        Matcher binding = session == null ? null : updateBinding(session);
        if (binding != null && binding.group(4).equals(String.valueOf(updateBoot()))) {
          BridgeClient candidate = pickLiveBridge();
          if (candidate != null) {
            synchronized (uiLock) {
              if (updateOwner == null) {
                updateAutomatic = binding.group(6) != null;
                updateOwner = candidate;
                updateSession = id;
              }
            }
          }
        }
      } catch (Exception unanswered) {}
    }
    boolean due = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
      == PackageInstaller.STATUS_PENDING_USER_ACTION;
    Intent confirm = due ? IntentCompat.getParcelableExtra(intent, Intent.EXTRA_INTENT, Intent.class) : null;
    boolean receiptRequired = due && intent.getBooleanExtra(UpdateStatusReceiver.RECEIPT_REQUIRED, false);
    BridgeClient owner;
    boolean automatic;
    synchronized (uiLock) {
      if (updateOwner == null || id != updateSession) {
        submit(installWorker, this::reconcileUpdate, () -> {});
        return;
      }
      updateDue = due;
      updateConfirm = confirm;
      updateReceiptRequired = receiptRequired;
      owner = updateOwner;
      automatic = updateAutomatic;
    }
    if (owner.inFront() && !automatic) confirmUpdate(owner);
    submit(installWorker, this::reconcileUpdate, () -> {});
  }

  private BridgeClient pickLiveBridge() {
    List<BridgeClient> live = BARRIER.liveBridges();
    for (BridgeClient bridge : live) {
      if (bridge.inFront()) return bridge;
    }
    return live.isEmpty() ? null : live.get(0);
  }

  private static boolean pastConfirmation(PackageInstaller.SessionInfo session, Intent confirm) {
    return session == null || confirm == null || session.getProgress() > 0.8f
      || session.isActive() && !"android.content.pm.action.CONFIRM_DEVELOPER_VERIFICATION".equals(confirm.getAction());
  }

  private Intent readUpdateConfirmation(RuntimeUpdatePause.Record record, PackageInstaller.SessionInfo session) {
    if (record == null || !record.committing || session == null || session.getSessionId() != record.session
      || !session.isSealed() || !UpdatePause.binds(context, config, record, session)) {
      return null;
    }
    try {
      if (record.boot != updateBoot() || !record.signer.equals(appSigner(context))) return null;
      Intent received = UpdateConfirmationReceipt.readUnopened(context, record);
      return received != null && !pastConfirmation(session, received) ? received : null;
    } catch (Exception unavailable) {
      return null;
    }
  }

  private void recoverUpdateConfirmation(BridgeClient bridge, int sessionId) {
    Intent received;
    try {
      var record = UpdatePause.store(context).read();
      if (record == null || record.session != sessionId) return;
      var current = context.getPackageManager().getPackageInstaller().getSessionInfo(sessionId);
      received = readUpdateConfirmation(record, current);
      if (received == null) return;
    } catch (Exception unavailable) {
      return;
    }
    Activity activity = bridge.activity();
    if (activity == null) return;
    activity.runOnUiThread(() -> {
      if (bridge.isDestroyed() || !bridge.inFront()) return;
      synchronized (uiLock) {
        if (updateConfirm != null && updateSession == sessionId) return;
        updateOwner = bridge;
        updateSession = sessionId;
        updateConfirm = received;
        updateReceiptRequired = true;
        updateAutomatic = false;
        updateOpen = false;
        updateDue = true;
      }
      confirmUpdate(bridge);
    });
  }

  private void reopenUpdateConfirmation(BridgeClient bridge, PackageInstaller.SessionInfo pending) {
    int id = pending.getSessionId();
    Intent confirm;
    BridgeClient owner;
    long asked;
    boolean open, due;
    synchronized (uiLock) {
      confirm = id == updateSession ? updateConfirm : null;
      owner = updateOwner;
      asked = updateAsked;
      open = updateOpen;
      due = updateDue;
    }
    if (confirm == null) {
      recoverUpdateConfirmation(bridge, id);
      return;
    }
    if (!pastConfirmation(pending, confirm)
      && (asked == 0 || System.nanoTime() - asked >= TimeUnit.SECONDS.toNanos(3))
      && (!open || owner == null || owner.inFront())
      && (!due || owner == null || owner == bridge)) {
      Activity activity = bridge.activity();
      if (activity == null) return;
      activity.runOnUiThread(() -> {
        if (bridge.isDestroyed() || !bridge.inFront()) return;
        try {
          var current = context.getPackageManager().getPackageInstaller().getSessionInfo(id);
          if (pastConfirmation(current, confirm)) return;
        } catch (RuntimeException unavailable) {
          return;
        }
        synchronized (uiLock) {
          if (updateSession != id || updateConfirm != confirm || updateAsked != asked
            || updateDue && updateOwner != null && updateOwner != bridge) {
            return;
          }
          updateAutomatic = false;
          updateOwner = bridge;
          updateOpen = false;
          updateDue = true;
        }
        confirmUpdate(bridge);
      });
    }
  }

  private void confirmUpdate(BridgeClient bridge) {
    final Intent confirm;
    final boolean receiptRequired;
    final int session;
    synchronized (uiLock) {
      if (!updateDue || updateOpen || updateConfirm == null) return;
      confirm = updateConfirm;
      receiptRequired = updateReceiptRequired;
      session = updateSession;
    }
    if (receiptRequired) {
      try {
        var record = UpdatePause.store(context).read();
        if (record == null || !record.committing || record.session != session || record.boot != updateBoot()
          || !UpdateConfirmationReceipt.markOpened(context, record, confirm)) {
          return;
        }
      } catch (Exception unavailable) {
        return;
      }
    }
    Activity activity = bridge.activity();
    if (activity == null || activity.isFinishing() || activity.isDestroyed()) return;
    synchronized (uiLock) {
      if (!updateDue || updateOpen || updateConfirm != confirm || updateSession != session) return;
      updateDue = false;
      updateOpen = true;
      updateAsked = System.nanoTime();
    }
    try {
      activity.startActivity(confirm);
    } catch (RuntimeException unavailable) {
      synchronized (uiLock) {
        if (updateOwner == bridge) updateOpen = false;
      }
    }
  }

  private byte[] readFinalUpdateManifest() throws Exception {
    String url = LauncherUpdateEndpoint.manifestUrl(context, config);
    long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(UPDATE_MANIFEST_RECHECK_MILLIS);
    var result = new FutureTask<>(() -> {
      LauncherUpdatePolicy.checkOfferDeadline(deadline);
      return LauncherUpdatePolicy.readUpdateManifest(
        LauncherUpdatePolicy.openUpdateConnection(
          url, config.allowedHosts(), config.allowCleartextLoopbackInDebug(),
          UPDATE_MANIFEST_RECHECK_MILLIS, UPDATE_MANIFEST_RECHECK_MILLIS, true, 0, deadline, null, null),
        deadline);
    });
    if (!submit(OFFER_READER, result, () -> result.cancel(false))) {
      throw new IOException("Update offer reader unavailable");
    }
    try {
      byte[] manifest = result.get(Math.max(0, deadline - System.nanoTime()), TimeUnit.NANOSECONDS);
      LauncherUpdatePolicy.checkOfferDeadline(deadline);
      return manifest;
    } catch (InterruptedException interrupted) {
      Thread.currentThread().interrupt();
      throw interrupted;
    } finally {
      result.cancel(true);
    }
  }

  private static boolean manifestNumberEquals(Object value, long expected) {
    return value instanceof Number && ((Number) value).doubleValue() == expected;
  }

  private static long manifestWholeNumber(Object value) {
    if (!(value instanceof Number)) return -1;
    double d = ((Number) value).doubleValue();
    if (!Double.isFinite(d) || d != Math.rint(d) || d <= 0 || d > Long.MAX_VALUE) return -1;
    return (long) d;
  }

  private JSONObject selectUpdateOffer(JSONObject document, String variant, String signer) throws Exception {
    if (config.releaseSchema().equals(document.opt("schema"))) return document;
    JSONArray releases = document.optJSONArray("releases");
    if (!config.indexSchema().equals(document.opt("schema")) || releases == null
      || releases.length() < 1 || releases.length() > 16) {
      return null;
    }
    Set<String> pairs = new HashSet<>();
    JSONObject selected = null;
    for (int i = 0; i < releases.length(); i++) {
      JSONObject row = releases.getJSONObject(i);
      String flavor = row.optString("variant"), root = row.optString("signerSha256");
      // An index may list other variants beside this one; only this variant's row for this signer is the offer.
      if (!config.releaseSchema().equals(row.opt("schema")) || flavor.isEmpty()
        || !LauncherUpdateUtil.isSha256Hex(root) || !pairs.add(flavor + ":" + root)) {
        return null;
      }
      if (variant.equals(flavor) && signer.equals(root)) selected = row;
    }
    return selected;
  }

  ParsedOffer parseOfferForDevice(byte[] manifestBytes, String signer) throws Exception {
    String decoded = StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(manifestBytes)).toString();
    JSONTokener parser = new JSONTokener(decoded);
    Object document = parser.nextValue();
    if (!(document instanceof JSONObject) || parser.nextClean() != 0) throw new IOException("Malformed update manifest");
    JSONObject offer = selectUpdateOffer((JSONObject) document, config.variant(), signer);
    if (offer == null) return null;
    if (!config.variant().equals(offer.opt("variant")) || !signer.equals(offer.opt("signerSha256"))) return null;
    String apkUrl = offer.optString("apkUrl", "");
    String sha256 = offer.optString("sha256", "");
    long sizeBytes = manifestWholeNumber(offer.opt("sizeBytes"));
    long versionCode = manifestWholeNumber(offer.opt("versionCode"));
    if (apkUrl.length() > 2048 || !LauncherUpdateUtil.isSha256Hex(sha256)
      || sizeBytes <= 0 || sizeBytes > LauncherUpdatePolicy.UPDATE_MAX_BYTES || versionCode < 1) {
      throw new IOException("Malformed update offer");
    }
    LauncherUpdatePolicy.requireUpdateUri(apkUrl, config.allowedHosts(), config.allowCleartextLoopbackInDebug());
    return new ParsedOffer(apkUrl, sha256, sizeBytes, versionCode);
  }

  private void requireCurrentUpdateOffer(String manifestSha256, String apkUrl, String sha256, long size, long versionCode, String signer) throws UpdateOfferUnavailable {
    try {
      if (signer == null) throw new UpdateOfferUnavailable("offer-unavailable", null);
      byte[] manifest = readFinalUpdateManifest();
      if (manifest == null) throw new UpdateOfferUnavailable("offer-withdrawn", null);
      if (manifestSha256 != null && !manifestSha256.equals(LauncherUpdateUtil.sha256Hex(manifest))) {
        String decoded = StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(manifest)).toString();
        throw new UpdateOfferUnavailable("offer-response-changed", decoded);
      }
      JSONTokener parser = new JSONTokener(new String(manifest, StandardCharsets.UTF_8));
      Object document = parser.nextValue();
      if (document instanceof JSONObject && parser.nextClean() == 0) {
        JSONObject offer = selectUpdateOffer((JSONObject) document, config.variant(), signer);
        if (offer != null
          && config.variant().equals(offer.opt("variant")) && signer.equals(offer.opt("signerSha256"))
          && apkUrl.equals(offer.opt("apkUrl")) && sha256.equals(offer.opt("sha256"))
          && manifestNumberEquals(offer.opt("sizeBytes"), size)
          && manifestNumberEquals(offer.opt("versionCode"), versionCode)) {
          return;
        }
      }
    } catch (UpdateOfferUnavailable changed) {
      throw changed;
    } catch (Exception unavailable) {}
    throw new UpdateOfferUnavailable("offer-unavailable", null);
  }

  private static void throwIfDestroyed(BridgeClient bridge) throws IOException {
    if (Thread.currentThread().isInterrupted() || bridge.isDestroyed()) throw new IOException("Update stopped");
  }

  private static void checkForegroundNotDestroyed(BridgeClient bridge) {
    if (bridge.isDestroyed()) Thread.currentThread().interrupt();
  }

  private static void disconnectAsync(HttpURLConnection connection) {
    if (connection == null) return;
    Thread closer = new Thread(() -> {
      try { connection.disconnect(); }
      catch (RuntimeException ignored) {}
    }, "ElizaUpdateDisconnect");
    closer.setDaemon(true);
    closer.start();
  }
}
