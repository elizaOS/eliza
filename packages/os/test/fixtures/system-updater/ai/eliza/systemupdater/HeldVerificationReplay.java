// SPDX-License-Identifier: MIT
package ai.eliza.systemupdater;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

public final class HeldVerificationReplay {
    static final String SOURCE = "alpha/fixture/device:17/F1/source:user/release-keys";
    static final String TARGET = "alpha/fixture/device:17/F2/target:user/release-keys";
    static final String BOOT = "boot-1";
    static final byte[] PAYLOAD = {1, 2, 3, 4};
    static final List<String> CASES = List.of("missing", "invalid", "symlink", "missing-archive", "changed",
            "ineligible", "engine-idle", "ready", "initial-absent", "initial-different", "initial-unavailable",
            "recheck-absent", "recheck-unavailable");

    static final class R {
        static final class string {
            static final int os_update_product = 1, os_update_device = 2, os_update_ota_certificate = 3;
        }
    }

    static final class Context {
        final File directory;
        final String certificate;
        final PowerManager power = new PowerManager();
        int finishes, schedules;
        boolean eligible = true;
        String status = "";

        Context(Path dir, String certificate) {
            this.directory = new File(dir.toString()) {
                @Override public long getUsableSpace() { return 3L * 1024 * 1024 * 1024; }
            };
            this.certificate = certificate;
        }

        File getFilesDir() { return directory; }
        String getString(int key) { return key == 1 ? "fixture" : key == 2 ? "device" : certificate; }
        <T> T getSystemService(Class<T> service) { return service.cast(power); }
    }

    static final class Run {
        boolean stopped, verifying;
        final Runnable finished;
        Run(Context context) { finished = () -> context.finishes++; }
    }

    static final class Handler {
        Handler(Looper ignored) { }
        void post(Runnable call) { call.run(); }
    }

    static final class Looper { static Looper getMainLooper() { return new Looper(); } }

    static final class Log { static void w(String tag, String message, Exception failure) { } }

    static final class PowerManager {
        int reboots;
        void reboot(String reason) {
            reboots++;
            if (Boolean.getBoolean("fixture.stopAtReboot")) Runtime.getRuntime().halt(85);
        }
    }

    static final class SystemUpdateJob {
        static void schedule(Context context, boolean requested, boolean immediate) { context.schedules++; }
    }

    static final class UpdateChannel {
        Candidate initial, next;
        int discoveries, unavailableAt;

        UpdateChannel(Candidate candidate) { initial = next = candidate; }

        Candidate discover() throws IOException {
            int attempt = ++discoveries;
            if (attempt == unavailableAt) throw new IOException("Fixture could not read the offer");
            return attempt == 1 ? initial : next;
        }

        File download(Candidate candidate, File directory) { throw new AssertionError("Held candidate downloaded"); }

        static final class DownloadDeferred extends IOException { }

        static final class Candidate {
            final String fingerprint = TARGET;
            final String sha256;
            final long bytes, timestamp = 2;
            Candidate(String digest, long bytes) { this.sha256 = digest; this.bytes = bytes; }
        }
    }

    static final class UpdateEngine {
        static int status, binds, unbinds;
        static final class UpdateStatusConstants { static final int UPDATED_NEED_REBOOT = 6; }
        boolean bind(UpdateEngineCallback callback, Handler handler) {
            binds++;
            callback.onStatusUpdate(status, 0);
            return true;
        }
        void unbind() { unbinds++; }
    }

    abstract static class UpdateEngineCallback {
        abstract void onStatusUpdate(int status, float progress);
        abstract void onPayloadApplicationComplete(int errorCode);
    }

    private static void check(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }

    private static byte[] hash(byte[] bytes) throws Exception {
        return MessageDigest.getInstance("SHA-256").digest(bytes);
    }

    private static void entry(ZipOutputStream zip, String name, byte[] bytes) throws IOException {
        zip.putNextEntry(new ZipEntry(name));
        zip.write(bytes);
        zip.closeEntry();
    }

    private static Path ota(Path directory) throws Exception {
        Path archive = directory.resolve("fixture.zip");
        String payloadHash = Base64.getEncoder().encodeToString(hash(PAYLOAD));
        try (var zip = new ZipOutputStream(Files.newOutputStream(archive))) {
            entry(zip, "META-INF/com/android/metadata", ("ota-type=AB\npre-device=device\npre-build=" + SOURCE
                    + "\npost-build=" + TARGET + "\npost-timestamp=2\npost-security-patch-level=2026-01-01\n")
                    .getBytes(StandardCharsets.UTF_8));
            entry(zip, "payload_properties.txt", ("FILE_SIZE=4\nMETADATA_SIZE=4\nFILE_HASH=" + payloadHash
                    + "\nMETADATA_HASH=" + payloadHash + "\n").getBytes(StandardCharsets.UTF_8));
            entry(zip, "payload.bin", PAYLOAD);
        }
        return archive;
    }

    private static List<String> contents(Path directory) throws Exception {
        try (var entries = Files.walk(directory)) {
            List<String> inventory = new ArrayList<>();
            for (Path entry : entries.sorted().toList()) {
                String name = directory.relativize(entry).toString();
                if (Files.isSymbolicLink(entry)) inventory.add(name + "->" + Files.readSymbolicLink(entry));
                else if (Files.isRegularFile(entry)) inventory.add(name + "=" + HexFormat.of().formatHex(hash(Files.readAllBytes(entry))));
                else inventory.add(name);
            }
            return inventory;
        }
    }

    private static OwnerResolutionStore.Pending approval(KeyPair signer, String nonce) throws Exception {
        OwnerResolution request = new OwnerResolution(OwnerResolution.Action.FINISH_SUPERSEDED,
                new OwnerResolution.Device("fixture", "device", "0123456789abcdef", BOOT, SOURCE),
                TARGET, "b".repeat(64), 2, new OwnerResolution.Offer(TARGET + "3", "c".repeat(64), 3), nonce, 3600);
        Signature signature = Signature.getInstance("SHA256withRSA");
        signature.initSign(signer.getPrivate()); signature.update(request.bytes());
        return new OwnerResolutionStore.Pending(request, signature.sign(), 10000);
    }

    private static void attemptAfterRestart(Path directory, String boundary) throws Exception {
        Context context = new Context(directory, "");
        JournalStore store = new JournalStore(context.directory);
        OwnerResolutionStore owners = new OwnerResolutionStore(context.directory);
        UpdateJournal saved = store.read();
        UpdateJournal current = saved.reconcile(SOURCE, BOOT);
        if (current != saved) store.write(saved, current);
        OwnerResolutionStore.Pending approved = owners.read();
        if (approved == null || !approved.challenge().isCurrent(current, approved.challenge().device, 10)) {
            Runtime.getRuntime().halt(41);
        }
        var key = KeyFactory.getInstance("RSA").generatePublic(new X509EncodedKeySpec(Files.readAllBytes(directory.resolve("public.der"))));
        check(approved.challenge().signedBy(key, approved.signature()), "Unverified QA decision");
        android.util.AtomicFile.beforeWrite = file -> {
            if (file.getName().equals(boundary)) Runtime.getRuntime().halt(85);
        };
        context.eligible = !boundary.equals("busy");
        boolean ordinary = boundary.equals("ordinary");
        if (boundary.equals("power") || ordinary) System.setProperty("fixture.stopAtReboot", "true");
        new UpdateRunner(context).attemptFinish(store, ordinary ? null : owners, ordinary ? null : approved.challenge());
        check(context.power.reboots == (context.eligible ? 1 : 0), "Incorrect reboot calls");
    }

    private static void child(Path directory, String where, int expected) throws Exception {
        Process running = new ProcessBuilder(Path.of(System.getProperty("java.home"), "bin", "java").toString(),
                "-cp", System.getProperty("java.class.path"), HeldVerificationReplay.class.getName(),
                "--owner-finish", directory.toString(), where).inheritIO().start();
        check(running.waitFor() == expected, "Unexpected finish outcome at " + where);
    }

    private static void finishInterruptions(Path root) throws Exception {
        KeyPair signer = KeyPairGenerator.getInstance("RSA").generateKeyPair();
        OwnerResolutionStore.Pending original = approval(signer, "d".repeat(64));
        OwnerResolutionStore.Pending fresh = approval(signer, "e".repeat(64));
        UpdateJournal ready = UpdateJournal.idle().download(SOURCE, TARGET, original.challenge().digest)
                .verified(SOURCE, TARGET, original.challenge().digest, 2).applyIntent(BOOT, true)
                .applying(BOOT).completedApply(BOOT, true, 0);
        for (String boundary : List.of("journal.json", "owner-resolution.v2", "busy", "power", "ordinary")) {
            Path directory = Files.createDirectory(root.resolve("finish-" + boundary));
            Files.write(directory.resolve("public.der"), signer.getPublic().getEncoded());
            JournalStore journal = new JournalStore(directory.toFile());
            OwnerResolutionStore owners = new OwnerResolutionStore(directory.toFile());
            journal.write(UpdateJournal.idle(), ready);
            owners.write(original);
            child(directory, boundary, boundary.equals("busy") ? 0 : 85);
            if (boundary.equals("ordinary")) {
                check(journal.read().phase == UpdateJournal.Phase.REBOOT_INTENT && journal.read().spentFinishNonce.isEmpty()
                        && owners.read().approved(), "An ordinary restart spent a separate owner decision");
                child(directory, "ready", 0);
            } else if (boundary.equals("journal.json")) {
                check(journal.read().phase == UpdateJournal.Phase.REBOOT_READY && owners.read().approved(),
                        "Process death before intent lost the signature");
                child(directory, "ready", 0);
            } else {
                UpdateJournal observed = journal.read();
                check(observed.phase == (boundary.equals("busy") ? UpdateJournal.Phase.REBOOT_READY : UpdateJournal.Phase.REBOOT_INTENT)
                        && observed.spentFinishNonce.equals(original.challenge().nonce), "Missing spent nonce at " + boundary);
                if (boundary.equals("owner-resolution.v2")) check(owners.read().approved(), "Cleanup unexpectedly committed");
                child(directory, "ready", 41);
                check(!original.challenge().matches(journal.read(), original.challenge().device), "Old signed file was admissible");
                owners.write(fresh);
                child(directory, "ready", 0);
            }
            check(journal.read().reconcile(TARGET, "boot-2").phase == UpdateJournal.Phase.COMPLETE,
                    "A boot into the target failed to complete");
        }
    }

    public static void main(String[] args) throws Exception {
        if (args[0].equals("--owner-finish")) { attemptAfterRestart(Path.of(args[1]), args[2]); return; }
        Path root = Path.of(args[0]);
        byte[] cert = Files.readAllBytes(Path.of(args[1]));
        finishInterruptions(root);
        Path trust = root.resolve("otacerts.zip");
        try (var zip = new ZipOutputStream(Files.newOutputStream(trust))) {
            entry(zip, "fixture.x509", cert);
            entry(zip, "rotation.x509", Files.readAllBytes(Path.of(args[2])));
        }
        System.setProperty("fixture.enrolled", args[1]);
        System.setProperty("fixture.otacerts", trust.toString());
        android.os.Build.FINGERPRINT = SOURCE;
        android.os.Build.TYPE = "user";
        android.os.Build.TAGS = "release-keys";
        android.os.Build.VERSION.SECURITY_PATCH = "2026-01-01";
        for (String mode : CASES) {
            Path directory = Files.createDirectory(root.resolve(mode));
            Path input = ota(directory);
            String digest = HexFormat.of().formatHex(hash(Files.readAllBytes(input)));
            var candidate = new UpdateChannel.Candidate(digest, Files.size(input));
            Path archive = directory.resolve(digest + ".zip"), payload = directory.resolve(digest + ".payload");
            if (mode.equals("missing-archive")) Files.delete(input);
            else Files.move(input, archive);
            if (mode.equals("invalid")) Files.write(payload, new byte[PAYLOAD.length]);
            else if (mode.equals("symlink")) Files.createSymbolicLink(payload, Path.of("absent"));
            else if (!mode.equals("missing") && !mode.equals("missing-archive")) Files.write(payload, PAYLOAD);
            Path scratch = Files.createDirectory(directory.resolve("pre-apply-payload-scratch-v1"));
            Files.createFile(scratch.resolve("owner"));
            Files.write(scratch.resolve("payload.partial"), PAYLOAD);
            Path untracked = Files.write(directory.resolve("payload-untracked.partial"), PAYLOAD);
            Path superseded = Files.write(directory.resolve("c".repeat(64) + ".zip"), PAYLOAD);
            Context context = new Context(directory, HexFormat.of().formatHex(hash(cert)));
            JournalStore store = new JournalStore(context.directory);
            store.write(UpdateJournal.idle(), UpdateJournal.idle().download(SOURCE, TARGET, digest)
                    .verified(SOURCE, TARGET, digest, candidate.timestamp).applyIntent(BOOT, true).applying(BOOT)
                    .completedApply(BOOT, true, 0));
            UpdateEngine.binds = UpdateEngine.unbinds = 0;
            UpdateEngine.status = mode.equals("ready") ? UpdateEngine.UpdateStatusConstants.UPDATED_NEED_REBOOT : 0;
            context.eligible = !mode.equals("ineligible");
            UpdateChannel channel = new UpdateChannel(candidate);
            var different = new UpdateChannel.Candidate("b".repeat(64), candidate.bytes);
            switch (mode) {
                case "initial-absent" -> channel.initial = null;
                case "initial-different" -> channel.initial = different;
                case "initial-unavailable" -> channel.unavailableAt = 1;
                case "changed" -> channel.next = different;
                case "recheck-absent" -> channel.next = null;
                case "recheck-unavailable" -> channel.unavailableAt = 2;
                default -> { }
            }
            List<String> before = contents(directory);
            Path retained = Files.isRegularFile(payload, LinkOption.NOFOLLOW_LINKS) ? payload : untracked;
            byte[] retainedBytes = Files.readAllBytes(retained);
            try (var open = Files.newInputStream(retained)) {
                new UpdateRunner(context).replay(store, channel);
                check(MessageDigest.isEqual(open.readAllBytes(), retainedBytes), "An open retained descriptor changed");
            }
            check(context.finishes == 1, "Held job did not finish exactly once: " + mode);
            check(UpdateEngine.binds == UpdateEngine.unbinds, "Engine observation stayed bound: " + mode);
            boolean reclaimed = Files.notExists(superseded, LinkOption.NOFOLLOW_LINKS);
            List<String> after = contents(directory);
            String supersededRow = superseded.getFileName() + "=";
            boolean restarted = store.read().phase == UpdateJournal.Phase.REBOOT_INTENT;
            for (List<String> inventory : List.of(before, after)) {
                inventory.removeIf(row -> row.startsWith(supersededRow) || (restarted && row.startsWith("journal.json=")));
            }
            check(before.equals(after), "Held verification changed artifact files: " + mode);
            System.out.printf(Locale.ROOT,
                    "{\"case\":\"%s\",\"phase\":\"%s\",\"engineBinds\":%d,\"reboots\":%d,\"schedules\":%d,"
                    + "\"offerReads\":%d,\"reclaimed\":%b,\"status\":\"%s\"}%n",
                    mode, store.read().phase.name(), UpdateEngine.binds, context.power.reboots, context.schedules,
                    channel.discoveries, reclaimed, context.status);
        }
    }
}
