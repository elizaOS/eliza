// SPDX-License-Identifier: MIT
package ai.eliza.systemupdater;

import com.sun.net.httpserver.HttpsConfigurator;
import com.sun.net.httpserver.HttpsServer;
import java.io.IOException;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.net.InetSocketAddress;
import java.net.URL;
import java.net.URLConnection;
import java.net.URLStreamHandler;
import java.nio.channels.FileLock;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HexFormat;
import java.util.List;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.KeyManagerFactory;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManagerFactory;

/** Real-filesystem replay of OS update cache retention and owner-scoped GC. */
public final class CacheRetentionReplay {
    private static final String BUILD_1 = "alpha/product/device:16/B1/1:user/release-keys";
    private static final String BUILD_2 = "alpha/product/device:16/B2/2:user/release-keys";
    private static final String BUILD_3 = "alpha/product/device:16/B3/3:user/release-keys";
    private static final String DIGEST_A = "a".repeat(64);
    private static final String DIGEST_OLD = "b".repeat(64);
    private static final String DIGEST_SYMLINK = "c".repeat(64);
    private static final String DIGEST_DIR = "d".repeat(64);
    private static final String DIGEST_LOCKED = "e".repeat(64);

    private static final List<String> passed = new ArrayList<>();
    private static final List<String> failures = new ArrayList<>();

    private static void require(boolean condition, String message) {
        if (!condition) failures.add(message);
    }

    private static Path createDir(Path root, String name) throws IOException {
        return Files.createDirectory(root.resolve(name)).toRealPath();
    }

    private static void seedCandidate(Path dir, String digest, int bytes) throws IOException {
        byte[] data = new byte[bytes];
        Arrays.fill(data, (byte) 0x5a);
        Files.write(dir.resolve(digest + ".zip"), data);
        Files.write(dir.resolve(digest + ".payload"), data);
        Files.write(dir.resolve(digest + ".partial"), data);
    }

    private static void seedOwnedScratch(Path dir, int bytes) throws IOException {
        Path slot = Files.createDirectories(dir.resolve("pre-apply-payload-scratch-v1"));
        Files.write(slot.resolve("owner"), new byte[0]);
        byte[] data = new byte[bytes];
        Arrays.fill(data, (byte) 0x3c);
        Files.write(slot.resolve("payload.partial"), data);
    }

    private static void seedUnknownEntries(Path dir) throws IOException {
        Files.writeString(dir.resolve("journal.json"), "{\"schema\":1}");
        Files.writeString(dir.resolve("journal.json.bak"), "{\"schema\":1}");
        Files.writeString(dir.resolve("notes.txt"), "keep");
        Files.writeString(dir.resolve("unrelated.zip"), "keep");
        Files.writeString(dir.resolve("F".repeat(64) + ".zip"), "uppercase-not-managed");
        Files.writeString(dir.resolve("short.partial"), "short-not-managed");
        Path customDir = Files.createDirectory(dir.resolve("unrelated-dir"));
        Files.writeString(customDir.resolve("inside.txt"), "keep");
    }

    private static void assertUnknownEntriesKept(Path dir, String label) {
        for (String name : new String[]{"journal.json", "journal.json.bak", "notes.txt",
                "unrelated.zip", "F".repeat(64) + ".zip", "short.partial"}) {
            require(Files.isRegularFile(dir.resolve(name), LinkOption.NOFOLLOW_LINKS),
                    label + ": removed unknown file " + name);
        }
        require(Files.isRegularFile(dir.resolve("unrelated-dir").resolve("inside.txt"), LinkOption.NOFOLLOW_LINKS),
                label + ": removed unrelated-dir/inside.txt");
    }

    private static void assertAllCandidateFilesKept(Path dir, String digest, String label) {
        for (String ext : new String[]{".zip", ".payload", ".partial"}) {
            require(Files.isRegularFile(dir.resolve(digest + ext), LinkOption.NOFOLLOW_LINKS),
                    label + ": deleted protected " + digest + ext);
        }
    }

    private static void assertAllCandidateFilesRemoved(Path dir, String digest, String label) {
        for (String ext : new String[]{".zip", ".payload", ".partial"}) {
            require(!Files.exists(dir.resolve(digest + ext), LinkOption.NOFOLLOW_LINKS),
                    label + ": retained superseded " + digest + ext);
        }
    }

    private static void testSettledPostBootStates(Path root) throws IOException {
        UpdateJournal rebootIntent = UpdateJournal.idle()
                .download(BUILD_1, BUILD_2, DIGEST_A)
                .verified(BUILD_1, BUILD_2, DIGEST_A)
                .applyIntent("boot-1", true)
                .applying("boot-1")
                .completedApply("boot-1", true, 0)
                .rebootIntent(true, true);

        UpdateJournal complete = rebootIntent.reconcile(BUILD_2, "boot-2");
        require(complete.phase == UpdateJournal.Phase.COMPLETE, "expected COMPLETE after target boot");
        Path completeDir = createDir(root, "settled-complete");
        seedCandidate(completeDir, DIGEST_A, 1024);
        seedCandidate(completeDir, DIGEST_OLD, 1024);
        seedOwnedScratch(completeDir, 1024);
        seedUnknownEntries(completeDir);
        UpdateCache.reclaim(completeDir.toFile(), complete);
        assertAllCandidateFilesRemoved(completeDir, DIGEST_A, "COMPLETE");
        assertAllCandidateFilesRemoved(completeDir, DIGEST_OLD, "COMPLETE");
        require(!Files.exists(completeDir.resolve("pre-apply-payload-scratch-v1").resolve("payload.partial")),
                "COMPLETE: retained owned scratch partial");
        require(Files.isRegularFile(completeDir.resolve("pre-apply-payload-scratch-v1").resolve("owner")),
                "COMPLETE: removed scratch owner marker");
        assertUnknownEntriesKept(completeDir, "COMPLETE");

        UpdateJournal sourceRetained = rebootIntent.reconcile(BUILD_1, "boot-2");
        require(sourceRetained.phase == UpdateJournal.Phase.SOURCE_RETAINED,
                "expected SOURCE_RETAINED after source boot");
        Path retainedDir = createDir(root, "settled-source-retained");
        seedCandidate(retainedDir, DIGEST_A, 1024);
        seedOwnedScratch(retainedDir, 1024);
        seedUnknownEntries(retainedDir);
        UpdateCache.reclaim(retainedDir.toFile(), sourceRetained);
        assertAllCandidateFilesRemoved(retainedDir, DIGEST_A, "SOURCE_RETAINED");
        require(!Files.exists(retainedDir.resolve("pre-apply-payload-scratch-v1").resolve("payload.partial")),
                "SOURCE_RETAINED: retained owned scratch partial");
        assertUnknownEntriesKept(retainedDir, "SOURCE_RETAINED");

        Path idleDir = createDir(root, "settled-idle");
        seedCandidate(idleDir, DIGEST_A, 1024);
        seedOwnedScratch(idleDir, 1024);
        seedUnknownEntries(idleDir);
        UpdateCache.reclaim(idleDir.toFile(), UpdateJournal.idle());
        assertAllCandidateFilesRemoved(idleDir, DIGEST_A, "IDLE");
        require(!Files.exists(idleDir.resolve("pre-apply-payload-scratch-v1").resolve("payload.partial")),
                "IDLE: retained owned scratch partial");
        assertUnknownEntriesKept(idleDir, "IDLE");
        passed.add("settled-post-boot");
    }

    private static void testProtectedApplyAndUncertainStates(Path root) throws IOException {
        UpdateJournal verified = UpdateJournal.idle()
                .download(BUILD_1, BUILD_2, DIGEST_A)
                .verified(BUILD_1, BUILD_2, DIGEST_A);
        UpdateJournal applyIntent = verified.applyIntent("boot-1", true);
        UpdateJournal applying = applyIntent.applying("boot-1");
        UpdateJournal rebootReady = applying.completedApply("boot-1", true, 0);
        UpdateJournal rebootIntent = rebootReady.rebootIntent(true, true);
        UpdateJournal failedAfterApply = applying.completedApply("boot-1", true, 1);
        UpdateJournal unknownAfterCrash = applying.reconcile(BUILD_1, "boot-1");
        require(unknownAfterCrash.phase == UpdateJournal.Phase.UNKNOWN,
                "reconcile of interrupted APPLYING must be UNKNOWN");

        UpdateJournal[] holdAllStates = {
                applyIntent, applying, rebootIntent, failedAfterApply, unknownAfterCrash
        };
        for (UpdateJournal journal : holdAllStates) {
            String label = journal.phase.name() + (journal.intentBoot.isEmpty() ? "" : "-boot");
            Path dir = createDir(root, "hold-" + label.toLowerCase(java.util.Locale.ROOT));
            seedCandidate(dir, DIGEST_A, 512);
            seedCandidate(dir, DIGEST_OLD, 512);
            seedOwnedScratch(dir, 512);
            seedUnknownEntries(dir);
            UpdateCache.reclaim(dir.toFile(), journal);
            assertAllCandidateFilesKept(dir, DIGEST_A, label);
            assertAllCandidateFilesKept(dir, DIGEST_OLD, label);
            require(Files.isRegularFile(dir.resolve("pre-apply-payload-scratch-v1").resolve("payload.partial")),
                    label + ": deleted scratch during protected phase");
            assertUnknownEntriesKept(dir, label);
        }

        // REBOOT_READY must preserve its own applied candidate and scratch while collecting superseded digests.
        Path readyDir = createDir(root, "hold-reboot-ready");
        seedCandidate(readyDir, DIGEST_A, 512);
        seedCandidate(readyDir, DIGEST_OLD, 512);
        seedOwnedScratch(readyDir, 512);
        seedUnknownEntries(readyDir);
        UpdateCache.reclaim(readyDir.toFile(), rebootReady);
        assertAllCandidateFilesKept(readyDir, DIGEST_A, "REBOOT_READY");
        assertAllCandidateFilesRemoved(readyDir, DIGEST_OLD, "REBOOT_READY");
        require(Files.isRegularFile(readyDir.resolve("pre-apply-payload-scratch-v1").resolve("payload.partial")),
                "REBOOT_READY: deleted scratch in post-apply state");
        assertUnknownEntriesKept(readyDir, "REBOOT_READY");
        passed.add("protected-states");
    }

    private static void testPreApplyStates(Path root) throws IOException {
        UpdateJournal downloading = UpdateJournal.idle().download(BUILD_1, BUILD_2, DIGEST_A);
        UpdateJournal verified = downloading.verified(BUILD_1, BUILD_2, DIGEST_A);
        UpdateJournal failedPreApply = downloading.failedBeforeApply();

        for (UpdateJournal journal : new UpdateJournal[]{downloading, verified, failedPreApply}) {
            String label = "preapply-" + journal.phase.name().toLowerCase(java.util.Locale.ROOT);
            Path dir = createDir(root, label);
            seedCandidate(dir, DIGEST_A, 512);
            seedCandidate(dir, DIGEST_OLD, 512);
            seedOwnedScratch(dir, 512);
            seedUnknownEntries(dir);
            UpdateCache.reclaim(dir.toFile(), journal);
            assertAllCandidateFilesKept(dir, DIGEST_A, label);
            assertAllCandidateFilesRemoved(dir, DIGEST_OLD, label);
            require(!Files.exists(dir.resolve("pre-apply-payload-scratch-v1").resolve("payload.partial")),
                    label + ": retained stale pre-apply scratch");
            assertUnknownEntriesKept(dir, label);
        }

        // Withdrawn pre-apply failure cancels to IDLE and collects its own files.
        UpdateJournal cancelled = failedPreApply.cancelUnapplied();
        Path cancelDir = createDir(root, "cancelled-preapply-failed");
        seedCandidate(cancelDir, DIGEST_A, 512);
        UpdateCache.reclaim(cancelDir.toFile(), cancelled);
        assertAllCandidateFilesRemoved(cancelDir, DIGEST_A, "CANCELLED_PREAPPLY_FAILED");
        passed.add("pre-apply-states");
    }

    private static void testSymlinksDirectoriesLocksAndUnrecognizedScratch(Path root) throws IOException {
        Path outside = createDir(root, "outside-target");
        Path secret = outside.resolve("secret.bin");
        Files.writeString(secret, "never-delete");

        Path dir = createDir(root, "adversarial-entries");
        seedCandidate(dir, DIGEST_OLD, 256);
        seedUnknownEntries(dir);
        Files.createSymbolicLink(dir.resolve(DIGEST_SYMLINK + ".zip"), secret);
        Files.createSymbolicLink(dir.resolve(DIGEST_SYMLINK + ".payload"), secret);
        Files.createSymbolicLink(dir.resolve(DIGEST_SYMLINK + ".partial"), secret);
        Path fakeZipDir = Files.createDirectory(dir.resolve(DIGEST_DIR + ".zip"));
        Files.writeString(fakeZipDir.resolve("nested.txt"), "keep-dir");
        Path emptyFakeDir = Files.createDirectory(dir.resolve(DIGEST_DIR + ".payload"));

        // Unrecognized scratch: extra file present -> must not delete payload.partial.
        seedOwnedScratch(dir, 256);
        Path scratchExtra = dir.resolve("pre-apply-payload-scratch-v1").resolve("foreign.txt");
        Files.writeString(scratchExtra, "keep");

        // Active FileLock on a .partial file must prevent deletion while held.
        Path lockedPartial = dir.resolve(DIGEST_LOCKED + ".partial");
        Files.writeString(lockedPartial, "in-progress-download");
        try (RandomAccessFile raf = new RandomAccessFile(lockedPartial.toFile(), "rw");
                FileLock held = raf.getChannel().tryLock()) {
            require(held != null, "test setup could not acquire FileLock");
            UpdateCache.reclaim(dir.toFile(), UpdateJournal.idle());
            require(Files.isRegularFile(lockedPartial, LinkOption.NOFOLLOW_LINKS),
                    "deleted .partial file while writer held FileLock");
        }

        assertAllCandidateFilesRemoved(dir, DIGEST_OLD, "ADVERSARIAL");
        require(Files.isSymbolicLink(dir.resolve(DIGEST_SYMLINK + ".zip")), "deleted symlink .zip");
        require(Files.isSymbolicLink(dir.resolve(DIGEST_SYMLINK + ".payload")), "deleted symlink .payload");
        require(Files.isSymbolicLink(dir.resolve(DIGEST_SYMLINK + ".partial")), "deleted symlink .partial");
        require(Files.isRegularFile(secret), "deleted symlink target outside cache dir");
        require(Files.isDirectory(fakeZipDir, LinkOption.NOFOLLOW_LINKS), "deleted non-empty managed-name dir");
        require(Files.isDirectory(emptyFakeDir, LinkOption.NOFOLLOW_LINKS), "deleted empty managed-name dir");
        require(Files.isRegularFile(dir.resolve("pre-apply-payload-scratch-v1").resolve("payload.partial")),
                "deleted scratch partial despite foreign entry in scratch dir");
        assertUnknownEntriesKept(dir, "ADVERSARIAL");

        // Once the lock is released, the stale .partial file is reclaimed cleanly.
        UpdateCache.reclaim(dir.toFile(), UpdateJournal.idle());
        require(!Files.exists(lockedPartial, LinkOption.NOFOLLOW_LINKS),
                "retained unlocked stale .partial after writer released lock");

        // Scratch without owner marker must never be deleted.
        Path noOwnerDir = createDir(root, "scratch-no-owner");
        Path slot = Files.createDirectory(noOwnerDir.resolve("pre-apply-payload-scratch-v1"));
        Files.writeString(slot.resolve("payload.partial"), "unauthenticated");
        UpdateCache.reclaim(noOwnerDir.toFile(), UpdateJournal.idle());
        require(Files.isRegularFile(slot.resolve("payload.partial")),
                "deleted scratch partial without owner marker");

        // Non-canonical symlinked storage directory must be refused without deleting anything.
        Path linkDir = root.resolve("symlink-storage-dir");
        Files.createSymbolicLink(linkDir, noOwnerDir);
        boolean refusedSymlinkDir = false;
        try {
            UpdateCache.reclaim(linkDir.toFile(), UpdateJournal.idle());
        } catch (IOException expected) {
            refusedSymlinkDir = true;
        }
        require(refusedSymlinkDir, "did not refuse symlinked storage directory");

        // Invalid or null digest passed to keepOnly must fail closed without deleting files.
        Path guardDir = createDir(root, "keep-only-guard");
        seedCandidate(guardDir, DIGEST_A, 128);
        for (String bad : new String[]{null, "not-a-digest", "A".repeat(64)}) {
            boolean refused = false;
            try {
                UpdateChannel.keepOnly(guardDir.toFile(), bad);
            } catch (IllegalArgumentException expected) {
                refused = true;
            }
            require(refused, "keepOnly accepted invalid digest: " + bad);
        }
        assertAllCandidateFilesKept(guardDir, DIGEST_A, "INVALID_DIGEST");
        passed.add("adversarial-guards");
    }

    private static void testOfferChurnAndSubsequentDownload(Path root, Path keyStore) throws Exception {
        byte[] bodyB = new byte[8192];
        for (int i = 0; i < bodyB.length; i++) bodyB[i] = (byte) (i * 17 + 3);
        String digestB = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bodyB));

        KeyStore keys = KeyStore.getInstance("PKCS12");
        try (InputStream input = Files.newInputStream(keyStore)) { keys.load(input, "fixture-pass".toCharArray()); }
        KeyManagerFactory kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
        kmf.init(keys, "fixture-pass".toCharArray());
        TrustManagerFactory tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        tmf.init(keys);
        SSLContext tls = SSLContext.getInstance("TLS");
        tls.init(kmf.getKeyManagers(), tmf.getTrustManagers(), null);
        HttpsURLConnection.setDefaultSSLSocketFactory(tls.getSocketFactory());
        HttpsServer server = HttpsServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.setHttpsConfigurator(new HttpsConfigurator(tls));
        server.createContext("/offer-b", exchange -> {
            exchange.sendResponseHeaders(200, bodyB.length);
            try (var out = exchange.getResponseBody()) { out.write(bodyB); }
            finally { exchange.close(); }
        });
        URL transport = new URL("https://127.0.0.1:" + server.getAddress().getPort() + "/offer-b");
        URL.setURLStreamHandlerFactory(protocol -> !"https".equals(protocol) ? null : new URLStreamHandler() {
            @Override protected URLConnection openConnection(URL ignored) throws IOException {
                return transport.openConnection();
            }
        });
        server.start();
        try {
            Path dir = createDir(root, "offer-churn");
            seedUnknownEntries(dir);
            // Offer A downloaded & verified, then offer changes to B before apply.
            UpdateJournal journal = UpdateJournal.idle()
                    .download(BUILD_1, BUILD_2, DIGEST_A)
                    .verified(BUILD_1, BUILD_2, DIGEST_A);
            seedCandidate(dir, DIGEST_A, 65536);
            seedOwnedScratch(dir, 32768);
            long beforeBytes = managedBytes(dir);
            require(beforeBytes == 65536L * 3 + 32768L, "unexpected initial managed byte count");

            journal = journal.cancelUnapplied();
            UpdateCache.reclaim(dir.toFile(), journal);
            require(managedBytes(dir) == 0L, "offer churn left uncollected bytes: " + managedBytes(dir));

            journal = journal.download(BUILD_1, BUILD_3, digestB);
            UpdateChannel channel = new UpdateChannel("https://updates.test/manifest",
                    new String[]{"updates.test"}, "fixture", "fixture");
            channel.download(new UpdateChannel.Candidate(new URL("https://updates.test/offer-b"),
                    digestB, BUILD_3, bodyB.length, 2), dir.toFile());
            UpdateCache.reclaim(dir.toFile(), journal);

            Path publishedB = dir.resolve(digestB + ".zip");
            require(Files.isRegularFile(publishedB) && Arrays.equals(Files.readAllBytes(publishedB), bodyB),
                    "subsequent valid offer B failed to publish exact bytes");
            assertAllCandidateFilesRemoved(dir, DIGEST_A, "OFFER_CHURN");
            require(managedBytes(dir) == bodyB.length, "cache retained bytes beyond active candidate B");
            assertUnknownEntriesKept(dir, "OFFER_CHURN");
        } finally {
            server.stop(0);
        }
        passed.add("offer-churn-download");
    }

    private static long managedBytes(Path dir) throws IOException {
        long total = 0;
        try (var entries = Files.newDirectoryStream(dir)) {
            for (Path entry : entries) {
                String name = entry.getFileName().toString();
                if (name.matches("[0-9a-f]{64}\\.(zip|payload|partial)")
                        && Files.isRegularFile(entry, LinkOption.NOFOLLOW_LINKS)) {
                    total += Files.size(entry);
                }
            }
        }
        Path scratchPartial = dir.resolve("pre-apply-payload-scratch-v1").resolve("payload.partial");
        if (Files.isRegularFile(scratchPartial, LinkOption.NOFOLLOW_LINKS)) {
            total += Files.size(scratchPartial);
        }
        return total;
    }

    private static String quote(String text) {
        return "\"" + text.replace("\\", "\\\\").replace("\"", "\\\"") + "\"";
    }

    public static void main(String[] args) throws Exception {
        Path root = Path.of(args[0]), keyStore = Path.of(args[1]), output = Path.of(args[2]);
        Files.createDirectories(root);
        testSettledPostBootStates(root);
        testProtectedApplyAndUncertainStates(root);
        testPreApplyStates(root);
        testSymlinksDirectoriesLocksAndUnrecognizedScratch(root);
        testOfferChurnAndSubsequentDownload(root, keyStore);

        StringBuilder json = new StringBuilder();
        json.append("{\"schema\":\"eliza-system-update-cache-retention/v1\",\"passed\":[");
        for (int i = 0; i < passed.size(); i++) {
            if (i > 0) json.append(',');
            json.append(quote(passed.get(i)));
        }
        json.append("],\"failures\":[");
        for (int i = 0; i < failures.size(); i++) {
            if (i > 0) json.append(',');
            json.append(quote(failures.get(i)));
        }
        json.append("]}\n");
        Files.writeString(output, json.toString());
        if (!failures.isEmpty()) throw new AssertionError(String.join("; ", failures));
        System.out.println("PASS " + passed.size() + " cache retention suites");
    }
}
