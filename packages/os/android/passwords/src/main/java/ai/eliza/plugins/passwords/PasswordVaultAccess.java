package ai.eliza.plugins.passwords;

import ai.eliza.plugins.securestore.nativeonly.CredentialAccessSession;
import ai.eliza.plugins.securestore.nativeonly.KnownSecretRedactor;
import ai.eliza.plugins.securestore.nativeonly.NativeDeadlineTimer;
import ai.eliza.plugins.securestore.nativeonly.PasswordVaultStore;
import ai.eliza.plugins.securestore.nativeonly.PaymentCardVaultStore;
import android.app.Activity;
import android.app.Application;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Bundle;
import java.io.File;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.security.keystore.KeyPermanentlyInvalidatedException;
import android.security.keystore.UserNotAuthenticatedException;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Objects;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.BooleanSupplier;

/**
 * Process-wide native vault custody selected by the trusted Android host.
 */
public final class PasswordVaultAccess {
  static final class NotAdmitted extends Exception { NotAdmitted() { super("Saved passwords are not available here", null, false, false); } }
  public static final class Locked extends Exception { Locked() { super("Saved passwords are locked", null, false, false); } }
  public static final class KeyInvalidated extends Exception { KeyInvalidated() { super("Saved passwords can no longer be decrypted on this device", null, false, false); } }
  public interface Operation<T> { T run(PasswordVaultStore store) throws Exception; }
  public interface CardOperation<T> { T run(PaymentCardVaultStore store) throws Exception; }
  public interface LockSubscription extends AutoCloseable { @Override void close(); }
  /** The host's own rule for whether the vault may be reached now, for example its account owner. */
  public interface Admission { boolean admit(Context context); }

  private static final AtomicLong ADMISSION_GENERATION = new AtomicLong(1);
  private static volatile Admission admission = context -> true;
  /**
   * Registers the host's admission rule, once, from {@code Application#onCreate} (Android runs it
   * before it binds the Autofill service). Every bridge, Autofill and transfer entry to the vault
   * asks it first and refuses with {@code not-admitted}. It may run on the main thread (Autofill and
   * the fill and save screens) or the bridge thread, so it must be fast, must not show UI and
   * returns false when it cannot decide. The default admits.
   */
  public static void setAdmission(Admission rule) {
    admission = rule;
    ADMISSION_GENERATION.incrementAndGet();
    PasswordVaultAccess current = instance;
    if (current != null) { current.invalidateRedactor(); current.drafts.clear(); }
  }
  static boolean admitted(Context context) { return admission.admit(context); }

  private static final String DEVICE_CUSTODY = "device-unlocked-v1";
  static final String CARDS_MOVED_WITHOUT_CODES = ".cards-moved-without-codes";
  private static boolean deviceCustodyInstalled;
  private static volatile Activity foreground;
  private static volatile PasswordVaultAccess instance;

  public static synchronized void installDeviceUnlockedCustody(Application app) {
    if (deviceCustodyInstalled) return;
    if (instance != null) throw new IllegalStateException("Password custody is already in use");
    deviceCustodyInstalled = true;
    app.registerActivityLifecycleCallbacks(new Application.ActivityLifecycleCallbacks() {
      @Override public void onActivityResumed(Activity activity) {
        Activity previous = foreground;
        foreground = activity;
        PasswordVaultAccess access = instance;
        if (previous != null && previous != activity && access != null) access.closeForeground();
      }
      @Override public void onActivityPaused(Activity activity) {
        if (foreground != activity) return;
        foreground = null;
        PasswordVaultAccess access = instance;
        if (access != null) access.closeForeground();
      }
      @Override public void onActivityCreated(Activity activity, Bundle state) {}
      @Override public void onActivityStarted(Activity activity) {}
      @Override public void onActivityStopped(Activity activity) {}
      @Override public void onActivitySaveInstanceState(Activity activity, Bundle state) {}
      @Override public void onActivityDestroyed(Activity activity) {}
    });
  }
  public static synchronized PasswordVaultAccess get(Context context) throws Exception {
    if (instance == null) instance = new PasswordVaultAccess(context, PasswordsConfig.of(context));
    return instance;
  }

  public final PasswordsConfig config;
  public final PasswordRequests requests = new PasswordRequests(SystemClock::elapsedRealtime, new SecureRandom());
  private final EditorDrafts drafts = new EditorDrafts(SystemClock::elapsedRealtime, new SecureRandom());
  private final PasswordVaultStore store;
  private final PaymentCardVaultStore cardStore;
  private final CredentialAccessSession grant;
  private final PasswordVaultStore storedVault;
  private final PaymentCardVaultStore storedCardVault;
  private final SharedPreferences custody;
  private final Context context;
  private final KnownSecretRedactor.Cache redactorCache = new KnownSecretRedactor.Cache();
  private final ArrayList<LockWatch> watches = new ArrayList<>();
  private final Handler main = new Handler(Looper.getMainLooper());

  private PasswordVaultAccess(Context context, PasswordsConfig config) throws Exception {
    this.context = context.getApplicationContext();
    this.config = config;
    PasswordVaultStore.KeyPolicy timedPolicy = new PasswordVaultStore.KeyPolicy(config.unlockSeconds, config.biometric);
    PasswordVaultStore original = new PasswordVaultStore(config.directory, config.alias, config.aad, timedPolicy);
    PaymentCardVaultStore originalCards = new PaymentCardVaultStore(config.directory, config.alias, config.aad, timedPolicy, config.keepCardSecurityCode);
    if (deviceCustodyInstalled) {
      File deviceDir = new File(config.directory, DEVICE_CUSTODY);
      PasswordVaultStore.KeyPolicy devicePolicy = PasswordVaultStore.KeyPolicy.deviceUnlocked(this.context);
      storedVault = original;
      storedCardVault = originalCards;
      store = new PasswordVaultStore(deviceDir, config.alias + "." + DEVICE_CUSTODY, config.aad, devicePolicy);
      cardStore = new PaymentCardVaultStore(deviceDir, config.alias + "." + DEVICE_CUSTODY, config.aad, devicePolicy, config.keepCardSecurityCode);
      custody = this.context.getSharedPreferences("eliza.passwords.custody", Context.MODE_PRIVATE);
      grant = CredentialAccessSession.foregroundWindow();
      retireOlderCards(custody, config.alias, config.keepCardSecurityCode, storedCardVault);
    } else {
      storedVault = null;
      storedCardVault = null;
      store = original;
      cardStore = originalCards;
      custody = null;
      grant = new CredentialAccessSession(SystemClock::elapsedRealtime, Math.max(5000L, config.unlockSeconds * 1000L - 2000L));
    }
  }

  // spec/os/android/passwords/vault.md, "A card security code is kept, asked for and filled only when the host opts in"
  static void retireOlderCards(SharedPreferences custody, String alias, boolean keepSecurityCode, PaymentCardVaultStore older) {
    if (keepSecurityCode || !custody.getBoolean(alias, false) || custody.getBoolean(alias + CARDS_MOVED_WITHOUT_CODES, false) || !older.exists()) return;
    try { older.destroy(); }
    catch (Exception retriedOnNextStart) { android.util.Log.w("PasswordVault", "Older card file was not deleted"); }
  }

  public boolean deviceUnlockedCustody() { return custody != null; }
  public boolean needsKeyAuthorization() {
    return deviceUnlockedCustody() && (storedVault.exists() || storedCardVault.exists()) && !custody.getBoolean(config.alias, false);
  }
  boolean activityCurrent(Activity activity) { return activity != null && foreground == activity && !activity.isFinishing() && !activity.isDestroyed(); }
  boolean ownerForeground() {
    Activity owner = foreground;
    return owner != null && activityCurrent(owner) && PasswordVaultStore.deviceUnlockedNow(context) && admitted(context);
  }
  String blockedDeviceReason() {
    if (!admitted(context)) return "not-admitted";
    if (!ownerForeground()) return "device-locked";
    return needsKeyAuthorization() ? keyReason() : null;
  }
  String keyReason() {
    try {
      return (storedVault.unrecoverable() || (storedCardVault != null && storedCardVault.unrecoverable()))
        ? "stored-key-unavailable" : "key-authorization-required";
    } catch (Exception unavailable) { return "key-authorization-required"; }
  }
  public boolean deviceWindowOpen() { return ownerForeground() && !needsKeyAuthorization(); }

  synchronized long openForeground(Activity activity) {
    if (!activityCurrent(activity) || !deviceWindowOpen()) return 0;
    long ticket = begin();
    return grant.complete(ticket, true) ? ticket : 0;
  }
  synchronized boolean finishKeyAuthorization(Activity activity, long ticket) throws Exception {
    if (!activityCurrent(activity) || !ownerForeground() || !grant.pending(ticket) || !needsKeyAuthorization()) return false;
    if (storedVault.exists()) storedVault.migrateToDeviceUnlocked(store);
    if (storedCardVault != null && storedCardVault.exists()) storedCardVault.migrateToDeviceUnlocked(cardStore);
    if (!activityCurrent(activity) || !ownerForeground()) return false;
    if (!custody.edit().putBoolean(config.alias, true).putBoolean(config.alias + CARDS_MOVED_WITHOUT_CODES, !config.keepCardSecurityCode).commit()) throw new java.io.IOException("Password custody could not be selected");
    invalidateRedactor();
    return grant.complete(ticket, true);
  }
  private void closeForeground() {
    Runnable dismiss;
    synchronized (this) {
      dismiss = SecretSurfaces.currentDismissal();
      grant.stop();
      invalidateRedactor();
      drafts.clear();
    }
    closeSurfaces(dismiss);
    notifyLocked();
  }

  public long begin() {
    long ticket;
    synchronized (this) { ticket = grant.begin(); }
    notifyLocked();
    return ticket;
  }
  public synchronized boolean complete(long ticket, boolean accepted) { return grant.complete(ticket, accepted); }
  public synchronized boolean unlocked() { return deviceUnlockedCustody() ? deviceWindowOpen() : grant.authenticated(); }
  public synchronized long ticket() {
    if (deviceUnlockedCustody()) {
      Activity owner = foreground;
      if (owner == null || !deviceWindowOpen()) return 0;
      if (!grant.authenticated()) return openForeground(owner);
    }
    return grant.currentTicket();
  }
  public synchronized boolean unlocked(long ticket) { return unlocked() && grant.authenticated(ticket); }
  public synchronized long remainingMillis() { return grant.remainingMillis(); }
  public synchronized boolean pending() { return grant.pending(); }
  public void lock() {
    synchronized (this) { grant.lock(); invalidateRedactor(); drafts.clear(); }
    notifyLocked();
  }
  public void lock(long ticket) {
    synchronized (this) { grant.lock(ticket); invalidateRedactor(); drafts.clear(); }
    notifyLocked();
  }
  void invalidateRedactor() { redactorCache.invalidate(); }

  // spec/os/android/passwords/vault.md, "A held draft opens one editor once and expires"
  public String holdEditorDraft(EditorDrafts.Kind kind, char[] value, BooleanSupplier stillCurrent) throws Exception {
    if (!admitted(context)) throw new NotAdmitted();
    String reference = drafts.hold(kind, value, stillCurrent);
    main.postDelayed(drafts::dropExpired, EditorDrafts.TTL_MILLIS);
    return reference;
  }

  void placeDraft(PasswordEditorPolicy.Request request, EditorDrafts.Kind kind, android.widget.EditText field) {
    char[] value = request.draft == null ? null : drafts.take(request.draft, kind);
    if (value == null) return;
    try { if (admitted(context)) field.setText(java.nio.CharBuffer.wrap(value)); }
    finally { java.util.Arrays.fill(value, '\0'); }
  }

  // spec/os/android/passwords/vault.md, "A native card editor saves only for its original unlock and owner"
  public LockSubscription onLocked(long ticket, Runnable listener) {
    LockWatch watch = new LockWatch(ticket, Objects.requireNonNull(listener));
    boolean live;
    synchronized (this) {
      live = unlocked(ticket);
      if (live) watches.add(watch);
    }
    if (!live) dispatch(watch::retire);
    else if (!deviceUnlockedCustody()) dispatch(watch::arm);
    return watch;
  }

  private void dispatch(Runnable action) {
    if (Looper.myLooper() == Looper.getMainLooper() && !Thread.holdsLock(this)) action.run();
    else main.post(action);
  }

  private void notifyLocked() {
    ArrayList<LockWatch> retired;
    synchronized (this) {
      if (watches.isEmpty()) return;
      retired = new ArrayList<>();
      for (var iterator = watches.iterator(); iterator.hasNext();) {
        LockWatch watch = iterator.next();
        if (grant.authenticated(watch.ticket)) continue;
        iterator.remove();
        retired.add(watch);
      }
    }
    for (LockWatch watch : retired) dispatch(watch::retire);
  }

  private final class LockWatch implements LockSubscription {
    private final long ticket;
    private final NativeDeadlineTimer deadline = new NativeDeadlineTimer();
    private Runnable listener;

    LockWatch(long ticket, Runnable listener) { this.ticket = ticket; this.listener = listener; }

    void arm() {
      synchronized (PasswordVaultAccess.this) { if (listener == null) return; }
      deadline.watch(() -> unlocked(ticket) ? remainingMillis() : 0, this::retire);
    }

    private Runnable detach() {
      synchronized (PasswordVaultAccess.this) {
        Runnable old = listener;
        listener = null;
        watches.remove(this);
        return old;
      }
    }

    void retire() {
      Runnable old = detach();
      if (old == null) return;
      deadline.close();
      try { old.run(); }
      catch (RuntimeException unavailable) { android.util.Log.w("PasswordVault", "Lock listener unavailable"); }
    }

    @Override public void close() {
      if (detach() != null) dispatch(deadline::close);
    }
  }

  /**
   * For the host's native lifecycle (for example a sign-out): locks, drops pending fill and save
   * requests, closes the editor and a revealed password, and expires the retiring owner's clipboard
   * lease. Open fill and save screens and a pending unlock fail on their next step.
   */
  public void lockAndClose() { lockAndDismiss(true); }

  void lockAndDismiss(boolean retireOwner) {
    Runnable dismiss;
    synchronized (this) {
      dismiss = SecretSurfaces.currentDismissal();
      grant.lock();
      invalidateRedactor();
      drafts.clear();
      if (retireOwner) {
        requests.clear();
        SecretSurfaces.retireClipboard();
      }
    }
    closeSurfaces(dismiss);
    notifyLocked();
  }

  /** Whether records are stored. Needs no grant and shows no prompt. */
  public boolean exists() { return store.exists() || cardStore.exists() || needsKeyAuthorization(); }
  /** Whether stored records can never be decrypted again (see {@link #resetUnrecoverable}). Needs no grant. */
  public boolean unrecoverable() throws Exception { return !needsKeyAuthorization() && (store.unrecoverable() || cardStore.unrecoverable()); }

  private void closeSurfaces(Runnable dismiss) {
    dispatch(() -> {
      PasswordEditor.dismissLocked();
      CardEditor.dismissLocked();
      dismiss.run();
    });
  }

  synchronized <T> T useForOwner(Context context, long ticket, Operation<T> delivery) throws Exception {
    if (!unlocked(ticket)) throw new Locked();
    if (!admitted(context)) throw new NotAdmitted();
    return use(ticket, delivery);
  }

  public synchronized <T> T use(Operation<T> operation) throws Exception {
    return use(ticket(), operation);
  }

  /** One operation starts under one live grant, serialized with lock and new challenges. */
  public synchronized <T> T use(long ticket, Operation<T> operation) throws Exception {
    if (!unlocked(ticket)) throw new Locked();
    if (!admitted(context)) throw new NotAdmitted();
    try {
      T value = operation.run(store);
      if (!admitted(context)) throw new NotAdmitted();
      if (deviceUnlockedCustody() && !unlocked(ticket)) throw new Locked();
      return value;
    }
    catch (UserNotAuthenticatedException expired) { lock(); throw new Locked(); }
    catch (KeyPermanentlyInvalidatedException | PasswordVaultStore.KeyLost invalidated) { lock(); throw new KeyInvalidated(); }
    catch (Exception failure) {
      Throwable cause = failure.getCause();
      if (cause instanceof UserNotAuthenticatedException) { lock(); throw new Locked(); }
      if (cause instanceof KeyPermanentlyInvalidatedException) { lock(); throw new KeyInvalidated(); }
      throw failure;
    }
  }

  synchronized <T> T useCardsForOwner(Context context, long ticket, CardOperation<T> delivery) throws Exception {
    if (!unlocked(ticket)) throw new Locked();
    if (!admitted(context)) throw new NotAdmitted();
    return useCards(ticket, delivery);
  }

  // spec/os/android/passwords/vault.md, "A native card editor saves only for its original unlock and owner"
  synchronized <T> T useEditorCards(long ticket, Object ownerMonitor, BooleanSupplier stillCurrent,
      CardOperation<T> operation) throws Exception {
    synchronized (ownerMonitor) {
      return useCards(ticket, store -> {
        boolean current;
        try { current = stillCurrent.getAsBoolean(); }
        catch (RuntimeException unavailable) { current = false; }
        if (!current || !unlocked(ticket)) throw new Locked();
        return operation.run(store);
      });
    }
  }

  public synchronized <T> T useCards(CardOperation<T> operation) throws Exception {
    return useCards(ticket(), operation);
  }

  public synchronized <T> T useCards(long ticket, CardOperation<T> operation) throws Exception {
    if (!unlocked(ticket)) throw new Locked();
    if (!admitted(context)) throw new NotAdmitted();
    try {
      T value = operation.run(cardStore);
      if (!admitted(context)) throw new NotAdmitted();
      if (deviceUnlockedCustody() && !unlocked(ticket)) throw new Locked();
      return value;
    }
    catch (UserNotAuthenticatedException expired) { lock(); throw new Locked(); }
    catch (KeyPermanentlyInvalidatedException | PasswordVaultStore.KeyLost invalidated) { lock(); throw new KeyInvalidated(); }
    catch (Exception failure) {
      Throwable cause = failure.getCause();
      if (cause instanceof UserNotAuthenticatedException) { lock(); throw new Locked(); }
      if (cause instanceof KeyPermanentlyInvalidatedException) { lock(); throw new KeyInvalidated(); }
      throw failure;
    }
  }

  /**
   * Redacts any known password, payment card, CVV/PIN, note, recovery code, or API key stored in
   * the native vaults using a cached O(N) {@link KnownSecretRedactor}. Raw secrets never leave
   * native code.
   */
  public KnownSecretRedactor.RedactionResult redactKnownSecrets(long ticket, String text) throws Exception {
    return redactKnownSecrets(ticket, Collections.singletonList(new KnownSecretRedactor.Passage(text, false))).get(0);
  }

  // spec/os/android/passwords/vault.md, "Page text matches a saved secret exactly, and my own words also match it loosely near a password cue"
  public synchronized List<KnownSecretRedactor.RedactionResult> redactKnownSecrets(long ticket, List<KnownSecretRedactor.Passage> passages) throws Exception {
    if (!unlocked(ticket)) { invalidateRedactor(); throw new Locked(); }
    if (!admitted(context)) { invalidateRedactor(); throw new NotAdmitted(); }
    boolean blank = true;
    for (KnownSecretRedactor.Passage passage : passages) blank &= passage.text() == null || passage.text().isEmpty();
    if (blank) return redactAll(KnownSecretRedactor.EMPTY, passages);
    try {
      long ownerGen = ADMISSION_GENERATION.get();
      KnownSecretRedactor redactor = redactorCache.getOrCompile(
        store.mutationVersion(),
        cardStore.mutationVersion(),
        ownerGen,
        () -> new KnownSecretRedactor.VaultSnapshot(store.exportEntries(), cardStore.exportEntries()));
      if (!admitted(context)) { invalidateRedactor(); throw new NotAdmitted(); }
      if (deviceUnlockedCustody() && !unlocked(ticket)) { invalidateRedactor(); throw new Locked(); }
      return redactAll(redactor, passages);
    }
    catch (UserNotAuthenticatedException expired) { lock(); throw new Locked(); }
    catch (KeyPermanentlyInvalidatedException | PasswordVaultStore.KeyLost invalidated) { lock(); throw new KeyInvalidated(); }
    catch (Exception failure) {
      Throwable cause = failure.getCause();
      if (cause instanceof UserNotAuthenticatedException) { lock(); throw new Locked(); }
      if (cause instanceof KeyPermanentlyInvalidatedException) { lock(); throw new KeyInvalidated(); }
      throw failure;
    }
  }

  private static List<KnownSecretRedactor.RedactionResult> redactAll(KnownSecretRedactor redactor, List<KnownSecretRedactor.Passage> passages) {
    List<KnownSecretRedactor.RedactionResult> redacted = new ArrayList<>(passages.size());
    for (KnownSecretRedactor.Passage passage : passages) redacted.add(redactor.redactPassage(passage));
    return redacted;
  }

  /**
   * Native/agent IPC entry point for redacting known vault secrets without exposing raw secrets.
   * When locked, not admitted, or unavailable, invalidates any cached trie and returns the input
   * untouched with zero replacements.
   */
  public static KnownSecretRedactor.RedactionResult redactKnownSecrets(Context context, String text) {
    String safe = text == null ? "" : text;
    if (context == null || !admitted(context)) {
      PasswordVaultAccess current = instance;
      if (current != null) current.invalidateRedactor();
      return new KnownSecretRedactor.RedactionResult(safe, 0);
    }
    try {
      PasswordVaultAccess access = get(context);
      if (!access.unlocked()) {
        access.invalidateRedactor();
        return new KnownSecretRedactor.RedactionResult(safe, 0);
      }
      return access.redactKnownSecrets(access.ticket(), safe);
    } catch (Exception unavailable) {
      PasswordVaultAccess current = instance;
      if (current != null) current.invalidateRedactor();
      return new KnownSecretRedactor.RedactionResult(safe, 0);
    }
  }

  /**
   * After the key is lost or invalidated the vault can never be read again. With a fresh unlock,
   * the user may delete it and start over; a readable vault is never deleted here.
   */
  public synchronized void resetUnrecoverable() throws Exception {
    if (!unlocked() || needsKeyAuthorization()) throw new Locked();
    boolean resetAny = false;
    if (store.unrecoverable()) { store.resetUnrecoverable(); resetAny = true; }
    if (cardStore.unrecoverable()) { cardStore.resetUnrecoverable(); resetAny = true; }
    if (!resetAny) throw new java.io.IOException("Saved passwords are not damaged");
    invalidateRedactor();
    requests.clear();
  }

  /**
   * Destroys the vault, readable or not, with no prompt and no grant: revokes the grant and
   * pending requests, deletes the key and the records, then closes open native surfaces. For the
   * host's native lifecycle after it has verified its own authority (for example an owner revoke).
   * This is deliberately not a {@code PluginMethod}: page script must not reach it. A clip from
   * this vault expires immediately. Throws if deletion failed; call it again to finish.
   */
  public void destroyVault() throws Exception {
    Runnable dismiss = null;
    try {
      synchronized (this) {
        dismiss = SecretSurfaces.currentDismissal();
        grant.lock();
        invalidateRedactor();
        drafts.clear();
        requests.clear();
        SecretSurfaces.retireClipboard();
        store.destroy();
        cardStore.destroy();
        if (storedVault != null) storedVault.destroy();
        if (storedCardVault != null) storedCardVault.destroy();
      }
    } finally {
      if (dismiss != null) closeSurfaces(dismiss);
      notifyLocked();
    }
  }

  /** Current signer digest for a newly captured app binding; null when ambiguous or unavailable. */
  static String currentSigner(Context context, String packageName) {
    try {
      PackageInfo info = context.getPackageManager().getPackageInfo(packageName, PackageManager.GET_SIGNING_CERTIFICATES);
      if (info.signingInfo == null || info.signingInfo.hasMultipleSigners()) return null;
      Signature[] history = info.signingInfo.getSigningCertificateHistory();
      if (history == null || history.length == 0) return null;
      byte[] digest = MessageDigest.getInstance("SHA-256").digest(history[history.length - 1].toByteArray());
      StringBuilder out = new StringBuilder(64);
      for (byte value : digest) out.append(Character.forDigit((value >> 4) & 15, 16)).append(Character.forDigit(value & 15, 16));
      return out.toString();
    } catch (Exception unavailable) { return null; }
  }
}
