// SPDX-License-Identifier: MIT
package ai.eliza.systemupdater;

import android.Manifest;
import android.app.admin.DevicePolicyManager;
import android.content.Context;
import android.content.pm.PackageManager;
import android.net.ConnectivityManager;
import android.net.NetworkCapabilities;
import android.os.BatteryManager;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.os.PowerManager;
import android.os.UpdateEngine;
import android.os.UserManager;
import android.provider.Settings;
import android.telecom.TelecomManager;
import android.util.Log;
import android.net.Uri;
import java.io.File;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.IOException;
import java.nio.file.Path;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.util.HexFormat;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

/** A single host worker owns discovery, verification, apply and reboot admission. */
final class UpdateRunner {
    private static UpdateRunner instance;
    private final Context context;
    private final ExecutorService serial = Executors.newSingleThreadExecutor();
    private final Handler main = new Handler(Looper.getMainLooper());
    private Run active;

    private static final class Run {
        final int job;
        final Runnable finished;
        volatile boolean stopped;
        Future<?> task;
        EngineInstaller installer;
        volatile boolean applying;
        volatile boolean resetting;
        boolean verifying;
        Run(int job, Runnable finished) { this.job = job; this.finished = finished; }
    }

    static synchronized UpdateRunner get(Context context) {
        if (instance == null) instance = new UpdateRunner(context.getApplicationContext());
        return instance;
    }

    private UpdateRunner(Context context) { this.context = context; }

    synchronized boolean running() { return active != null; }

    synchronized boolean start(int job, Runnable finished) {
        if (active != null) return false;
        Run run = active = new Run(job, finished);
        run.task = serial.submit(() -> execute(run));
        return true;
    }

    synchronized boolean stop(int job) {
        Run run = active;
        if (run == null || run.job != job) return false;
        run.stopped = true;
        // The update engine owns an accepted apply. Do not cancel or repeat it here.
        if (!run.applying && !run.resetting) { run.task.cancel(true); active = null; return true; }
        return false;
    }

    static void status(Context context, String message) {
        context.getSharedPreferences("update-status", Context.MODE_PRIVATE).edit()
                .putString("message", message).apply();
        Log.i("ElizaSystemUpdater", message);
    }

    void exportResolution(OwnerResolution.Action action, Uri destination) {
        serial.execute(() -> {
            try {
                File directory = context.getFilesDir().getCanonicalFile();
                OwnerResolution.Device device = resolutionDevice();
                OwnerResolutionStore owner = new OwnerResolutionStore(directory);
                UpdateJournal current = owner.readJournal(new JournalStore(directory), () -> device);
                requireAppliedCandidate(current, device);
                OwnerResolution.Offer replacement = OwnerResolution.Offer.NONE;
                if (action == OwnerResolution.Action.FINISH_SUPERSEDED) {
                    if (current.withdrawn) throw new IOException("The release owner has withdrawn this update");
                    UpdateChannel.Candidate offered = channel().discover();
                    if (offered == null || offered.timestamp <= current.targetTimestamp) throw new IOException("No newer replacement offer");
                    replacement = ownerOffer(offered);
                }
                byte[] nonce = new byte[32];
                new SecureRandom().nextBytes(nonce);
                OwnerResolution challenge = new OwnerResolution(action, device, current.targetBuild, current.packageSha256,
                        current.targetTimestamp, replacement, HexFormat.of().formatHex(nonce), now() + OwnerResolution.VALID_SECONDS);
                try (OutputStream stream = context.getContentResolver().openOutputStream(destination, "wt")) {
                    if (stream == null) throw new IOException("The selected document is unavailable");
                    stream.write(challenge.bytes());
                }
                owner.write(new OwnerResolutionStore.Pending(challenge, new byte[0],
                        SystemClock.elapsedRealtime() + 1000L * OwnerResolution.VALID_SECONDS));
                status(context, "Owner request saved");
            } catch (IOException | RuntimeException failure) {
                Log.w("ElizaSystemUpdater", "Owner request export refused", failure);
                status(context, "No eligible applied update request could be saved");
            }
        });
    }

    void importResolution(Uri source) {
        serial.execute(() -> {
            try {
                File directory = context.getFilesDir().getCanonicalFile();
                JournalStore store = new JournalStore(directory);
                OwnerResolutionStore owner = new OwnerResolutionStore(directory);
                OwnerResolution.Device device = resolutionDevice();
                UpdateJournal current = owner.readJournal(store, () -> device);
                requireAppliedCandidate(current, device);
                OwnerResolutionStore.Pending pending = owner.read();
                if (!usable(pending, current, device)) throw new IOException("The owner request is not current");
                byte[] signature;
                try (InputStream input = context.getContentResolver().openInputStream(source)) {
                    if (input == null) throw new IOException("The selected decision is unavailable");
                    signature = input.readNBytes(OwnerResolution.MAX_SIGNATURE_BYTES + 1);
                }
                if (!signed(pending.challenge(), signature)) throw new GeneralSecurityException("Owner signature refused");
                if (pending.challenge().action == OwnerResolution.Action.RECOVER_WITHDRAWN) {
                    status(context, recover(store, owner, current, device.boot()));
                    return;
                }
                owner.write(new OwnerResolutionStore.Pending(pending.challenge(), signature, pending.expiresElapsed()));
                status(context, "Owner decision verified; waiting for idle conditions");
                SystemUpdateJob.schedule(context, true, false);
            } catch (IOException | GeneralSecurityException | RuntimeException failure) {
                Log.w("ElizaSystemUpdater", "Owner decision import refused", failure);
                status(context, "Owner decision could not be verified or applied");
            }
        });
    }

    /**
     * Record the withdrawal and its recovery intent in one write, which also retires the decision's challenge, then
     * consume the decision and ask the engine to keep the source slot. From the intent on, every job repeats the reset.
     */
    private String recover(JournalStore store, OwnerResolutionStore owner, UpdateJournal current, String boot) throws IOException {
        UpdateJournal withdrawn = current.ownerWithdrawal(boot);
        UpdateJournal intent = withdrawn.recoveryIntent(boot);
        if (!recordable(intent)) {
            if (withdrawn != current) store.write(current, withdrawn);
            return UNRECORDABLE_RECOVERY;
        }
        store.write(current, intent);
        owner.write(null);
        try { return keepSource(store, intent); }
        catch (IOException | RuntimeException retried) {
            Log.w("ElizaSystemUpdater", "Owner recovery will be retried", retried);
            SystemUpdateJob.schedule(context, true, false);
            return "The withdrawal is recorded. Keeping this build active will be retried.";
        }
    }

    private static final String UNRECORDABLE_RECOVERY =
            "This build cannot record another withdrawn update. The withdrawn update stays held and needs review.";

    private static boolean recordable(UpdateJournal intent) throws IOException {
        return JournalStore.fits(intent.sourceRetained(intent.sourceBuild));
    }

    /** Only a reset that returned settles a recovery; one whose outcome cannot be recorded is not attempted. */
    private static String keepSource(JournalStore store, UpdateJournal intent) throws IOException {
        if (!recordable(intent)) return UNRECORDABLE_RECOVERY;
        EngineInstaller.keepSourceSlot();
        store.write(intent, intent.sourceRetained(android.os.Build.FINGERPRINT));
        return "The release owner withdrew this update. The current build stays active.";
    }

    private OwnerResolution.Device resolutionDevice() throws IOException {
        String id = Settings.Secure.getString(context.getContentResolver(), Settings.Secure.ANDROID_ID);
        String boot = boot();
        String product = context.getString(R.string.os_update_product);
        String device = context.getString(R.string.os_update_device);
        if (id == null || !product.equals(android.os.Build.PRODUCT) || !device.equals(android.os.Build.DEVICE)) {
            throw new IOException("Enrolled device identity is unavailable");
        }
        return new OwnerResolution.Device(product, device, id, boot, android.os.Build.FINGERPRINT);
    }

    private void requireAppliedCandidate(UpdateJournal current, OwnerResolution.Device device) throws IOException {
        if (!context.getResources().getBoolean(R.bool.os_update_enabled) || !downloadAllowed()
                || current.phase != UpdateJournal.Phase.REBOOT_READY
                || !device.installed().equals(current.sourceBuild) || !device.boot().equals(current.intentBoot)
                || EngineInstaller.observeStatus() != UpdateEngine.UpdateStatusConstants.UPDATED_NEED_REBOOT) {
            throw new IOException("No current applied candidate");
        }
    }

    private static boolean usable(OwnerResolutionStore.Pending pending, UpdateJournal current, OwnerResolution.Device device) {
        return pending != null && SystemClock.elapsedRealtime() <= pending.expiresElapsed()
                && pending.challenge().isCurrent(current, device, now());
    }

    private boolean signed(OwnerResolution challenge, byte[] signature) throws GeneralSecurityException {
        return challenge.signedBy(OwnerResolution.enrolledKey(context.getString(R.string.os_update_owner_certificate),
                context.getString(R.string.os_update_ota_certificate)), signature);
    }

    private static long now() { return System.currentTimeMillis() / 1000; }

    private static OwnerResolution.Offer ownerOffer(UpdateChannel.Candidate candidate) {
        return new OwnerResolution.Offer(candidate.fingerprint, candidate.sha256, candidate.timestamp);
    }

    private UpdateChannel channel() throws IOException {
        return new UpdateChannel(context.getString(R.string.os_update_manifest),
                context.getResources().getStringArray(R.array.os_update_hosts),
                context.getString(R.string.os_update_product), context.getString(R.string.os_update_device));
    }

    private void execute(Run run) {
        try {
            // Android exposes app storage through /data/user/0 as well as /data/data.
            // Bind the trusted framework directory once before validating child paths.
            File directory = context.getFilesDir().getCanonicalFile();
            JournalStore store = new JournalStore(directory);
            if (!context.getResources().getBoolean(R.bool.os_update_enabled)) {
                finish(run, "System updates are not configured"); return;
            }
            if (!userReady()) { finish(run, "Waiting for the phone's owner to unlock it"); return; }
            OwnerResolutionStore owner = new OwnerResolutionStore(directory);
            UpdateJournal current = owner.readJournal(store, this::resolutionDevice);
            UpdateJournal observed = current.reconcile(android.os.Build.FINGERPRINT, boot());
            if (observed != current) { store.write(current, observed); current = observed; }
            if (current.phase == UpdateJournal.Phase.RECOVERY_INTENT) {
                run.resetting = true;
                try { finish(run, keepSource(store, current)); }
                catch (IOException | RuntimeException retried) {
                    Log.w("ElizaSystemUpdater", "Owner recovery will be retried", retried);
                    SystemUpdateJob.schedule(context, true, false);
                    finish(run, "Keeping this build active will be retried.");
                }
                finally { run.resetting = false; }
                return;
            }
            if (!downloadAllowed()) { finish(run, "Waiting for enough battery and an unmetered network"); return; }
            if (current.phase == UpdateJournal.Phase.UNKNOWN
                    || (current.phase == UpdateJournal.Phase.FAILED && !current.intentBoot.isEmpty())) {
                finish(run, "An earlier system update needs review"); return;
            }
            UpdateCache.reclaim(directory, current);
            UpdateChannel channel = channel();
            UpdateChannel.Candidate candidate;
            try {
                candidate = channel.discover();
            } catch (IOException unavailable) {
                if (current.phase != UpdateJournal.Phase.REBOOT_READY) throw unavailable;
                if (resolveApplied(run, store, owner, current, channel, null)) return;
                heldOfferUnavailable(run, unavailable);
                return;
            }
            if (current.phase == UpdateJournal.Phase.REBOOT_READY
                    && resolveApplied(run, store, owner, current, channel, candidate)) return;
            if ((current.isUnapplied()
                    || (current.phase == UpdateJournal.Phase.FAILED && current.intentBoot.isEmpty()))
                    && (candidate == null || !current.targetBuild.equals(candidate.fingerprint)
                    || !current.packageSha256.equals(candidate.sha256))) {
                UpdateJournal idle = current.cancelUnapplied();
                store.write(current, idle); current = idle;
            }
            UpdateCache.reclaim(directory, current);
            if (candidate == null) {
                finish(run, current.phase == UpdateJournal.Phase.REBOOT_READY
                        ? heldOfferStatus(null) : "No newer system update was offered");
                return;
            }
            if (current.phase == UpdateJournal.Phase.FAILED) {
                finish(run, "The rejected system update needs review"); return;
            }
            if (current.phase == UpdateJournal.Phase.IDLE || current.phase == UpdateJournal.Phase.COMPLETE
                    || current.phase == UpdateJournal.Phase.SOURCE_RETAINED) {
                String installed = android.os.Build.FINGERPRINT;
                if (current.recoveredCandidate(installed, candidate.fingerprint, candidate.sha256)) {
                    finish(run, "The release owner withdrew this update. The current build stays active.");
                    return;
                }
                UpdateJournal next = current.download(installed, candidate.fingerprint, candidate.sha256);
                store.write(current, next); current = next;
            }
            if (!current.targetBuild.equals(candidate.fingerprint)
                    || !current.packageSha256.equals(candidate.sha256)) {
                finish(run, heldOfferStatus(candidate)); return;
            }
            boolean unapplied = current.isUnapplied();
            Path scratch = unapplied
                    ? PackageVerifier.reclaimExtractionScratch(directory.toPath()) : null;
            File ota = new File(directory, candidate.sha256 + ".zip");
            if (!ota.exists()) {
                if (current.phase != UpdateJournal.Phase.DOWNLOADING) {
                    finish(run, "The verified update package is unavailable"); return;
                }
                status(context, "Downloading system update");
                ota = channel.download(candidate, directory);
            }
            status(context, "Verifying system update");
            run.verifying = unapplied;
            VerifiedPayload payload = PackageVerifier.verify(ota, directory,
                    candidate.sha256, candidate.bytes, candidate.fingerprint, candidate.timestamp,
                    context.getString(R.string.os_update_product), context.getString(R.string.os_update_device),
                    context.getString(R.string.os_update_ota_certificate), scratch);
            run.verifying = false;
            if (current.phase == UpdateJournal.Phase.DOWNLOADING) {
                UpdateJournal next = current.verified(android.os.Build.FINGERPRINT,
                        payload.targetBuild, payload.otaSha256, payload.targetTimestamp);
                store.write(current, next); current = next;
            }
            if (run.stopped) { finish(run, "System update check paused"); return; }
            if (current.phase == UpdateJournal.Phase.REBOOT_READY) {
                rebootIfAllowed(run, store, channel, candidate); return;
            }
            if (current.phase != UpdateJournal.Phase.VERIFIED || !installAllowed()) {
                SystemUpdateJob.schedule(context, true, false);
                finish(run, "System update will install when the phone is idle"); return;
            }
            if (!same(candidate, channel.discover())) {
                finish(run, "The update offer changed before installation"); return;
            }
            run.installer = new EngineInstaller(store, serial, this::boot);
            run.applying = true;
            status(context, "Installing system update");
            run.installer.apply(payload, () -> !run.stopped && installAllowed(), (result, message) -> {
                run.applying = false;
                if (result == EngineInstaller.Result.REBOOT_READY) {
                    try { rebootIfAllowed(run, store, channel, candidate); }
                    catch (Exception failure) { failure(run, failure); }
                } else finish(run, message);
            });
            main.postDelayed(() -> serial.execute(() -> {
                synchronized (UpdateRunner.this) { if (active != run || !run.applying) return; }
                run.installer.detach();
            }), 30 * 60_000L);
        } catch (Exception error) { failure(run, error); }
    }

    private boolean resolveApplied(Run run, JournalStore store, OwnerResolutionStore owner, UpdateJournal current,
                                   UpdateChannel channel, UpdateChannel.Candidate offered) throws IOException, GeneralSecurityException {
        if (current.withdrawn) {
            finish(run, "The release owner withdrew this update. It stays held until a current signed recovery decision is imported.");
            return true;
        }
        OwnerResolutionStore.Pending saved = owner.read();
        if (saved == null || !saved.approved() || saved.challenge().action != OwnerResolution.Action.FINISH_SUPERSEDED
                || !usable(saved, current, resolutionDevice())) return false;
        OwnerResolution command = saved.challenge();
        if (!signed(command, saved.signature())) throw new GeneralSecurityException("Owner signature refused");
        if (run.stopped || !installAllowed()) {
            SystemUpdateJob.schedule(context, true, false);
            finish(run, "Owner decision verified; waiting for idle conditions");
            return true;
        }
        UpdateChannel.Candidate currentOffer;
        try { currentOffer = channel.discover(); }
        catch (IOException unavailable) { heldOfferUnavailable(run, unavailable); return true; }
        if (offered == null || !same(offered, currentOffer) || !command.replacement.equals(ownerOffer(currentOffer))) {
            return false;
        }
        if (EngineInstaller.observeStatus() != UpdateEngine.UpdateStatusConstants.UPDATED_NEED_REBOOT) {
            finish(run, "System update engine state needs review"); return true;
        }
        if (!usable(saved, current, resolutionDevice()) || run.stopped || !installAllowed()) {
            finish(run, "Owner decision held; check the device again"); return true;
        }
        requestRestart(run, store, owner, command);
        return true;
    }

    private void rebootIfAllowed(Run run, JournalStore store, UpdateChannel channel,
            UpdateChannel.Candidate candidate) throws IOException {
        if (run.stopped || !installAllowed()) {
            SystemUpdateJob.schedule(context, true, false);
            finish(run, "System update is ready; waiting for idle restart conditions"); return;
        }
        UpdateChannel.Candidate offered;
        try {
            offered = channel.discover();
        } catch (IOException unavailable) {
            heldOfferUnavailable(run, unavailable);
            return;
        }
        if (!same(candidate, offered)) {
            SystemUpdateJob.schedule(context, true, false);
            finish(run, heldOfferStatus(offered)); return;
        }
        if (EngineInstaller.observeStatus() != UpdateEngine.UpdateStatusConstants.UPDATED_NEED_REBOOT) {
            finish(run, "System update engine state needs review"); return;
        }
        if (run.stopped || !installAllowed()) {
            SystemUpdateJob.schedule(context, true, false);
            finish(run, "Waiting for idle restart conditions"); return;
        }
        requestRestart(run, store, null, null);
    }

    /** The durable intent spends the exact finish decision before Android can be asked to restart. */
    private void requestRestart(Run run, JournalStore store, OwnerResolutionStore owner, OwnerResolution command) throws IOException {
        PowerManager power = context.getSystemService(PowerManager.class);
        if (power == null) throw new IOException("Power service unavailable");
        UpdateJournal current = store.read();
        UpdateJournal intent = command == null ? current.rebootIntent(true, true) : current.ownerRebootIntent(command.nonce);
        store.write(current, intent);
        if (owner != null) owner.write(null);
        if (run.stopped || !installAllowed()) {
            store.write(intent, intent.reconcile(current.sourceBuild, current.intentBoot));
            SystemUpdateJob.schedule(context, true, false);
            finish(run, owner == null ? "Restart conditions changed" : "Restart conditions changed; export a new owner request");
            return;
        }
        status(context, "Restarting to finish the system update");
        power.reboot("system-update");
        finish(run, "System restart requested");
    }

    private boolean userReady() {
        UserManager users = context.getSystemService(UserManager.class);
        return users != null && users.isSystemUser() && users.isUserUnlocked() && !users.isManagedProfile();
    }

    private boolean downloadAllowed() {
        BatteryManager battery = context.getSystemService(BatteryManager.class);
        ConnectivityManager connectivity = context.getSystemService(ConnectivityManager.class);
        DevicePolicyManager policy = context.getSystemService(DevicePolicyManager.class);
        if (!userReady() || battery == null || (!battery.isCharging() && battery.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY) < 50) || connectivity == null || policy == null
                || policy.getSystemUpdatePolicy() != null) return false;
        NetworkCapabilities network = connectivity.getNetworkCapabilities(connectivity.getActiveNetwork());
        return network != null && network.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                && network.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
                && network.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED);
    }

    private boolean installAllowed() {
        PowerManager power = context.getSystemService(PowerManager.class);
        TelecomManager phone = context.getSystemService(TelecomManager.class);
        if (!downloadAllowed() || power == null || power.isInteractive() || phone == null
                || context.checkSelfPermission(Manifest.permission.READ_PHONE_STATE) != PackageManager.PERMISSION_GRANTED) return false;
        try { return !phone.isInCall(); }
        catch (SecurityException unavailable) { return false; }
    }

    private String boot() {
        int count = Settings.Global.getInt(context.getContentResolver(), Settings.Global.BOOT_COUNT, -1);
        if (count < 0) throw new IllegalStateException("Boot identity unavailable");
        return "boot-" + count;
    }

    private static String heldOfferStatus(UpdateChannel.Candidate offered) {
        return offered == null
                ? "No matching offer for the applied system update. Automatic restart is on hold."
                : "The current offer differs from the applied system update. Automatic restart is on hold.";
    }

    private void heldOfferUnavailable(Run run, IOException unavailable) {
        Log.w("ElizaSystemUpdater", "Could not check the applied system update offer", unavailable);
        finish(run, "Could not check the offer for the applied system update. Automatic restart is on hold.");
    }

    private static boolean same(UpdateChannel.Candidate first, UpdateChannel.Candidate next) {
        return next != null && first.sha256.equals(next.sha256)
                && first.fingerprint.equals(next.fingerprint) && first.timestamp == next.timestamp
                && first.bytes == next.bytes;
    }

    private void failure(Run run, Exception failure) {
        Log.w("ElizaSystemUpdater", "System update operation stopped", failure);
        if (run.verifying && !run.stopped) {
            try {
                JournalStore store = new JournalStore(context.getFilesDir());
                UpdateJournal before = store.read();
                if (failure instanceof PackageVerifier.StorageDeferred && before.isUnapplied()) {
                    finish(run, "Waiting for enough storage to verify the system update");
                    return;
                }
                store.write(before, before.failedBeforeApply());
            } catch (Exception unconfirmed) {
                Log.w("ElizaSystemUpdater", "Rejected-package state is unconfirmed", unconfirmed);
            }
        }
        if (failure instanceof UpdateChannel.DownloadDeferred && !run.stopped) SystemUpdateJob.schedule(context, true, false);
        finish(run, failure instanceof GeneralSecurityException
                ? "System update signature was refused" : "System update could not be completed; its state is retained");
    }

    private synchronized void finish(Run run, String message) {
        if (active != run) return;
        status(context, message); active = null;
        if (!run.stopped) main.post(run.finished);
    }
}
