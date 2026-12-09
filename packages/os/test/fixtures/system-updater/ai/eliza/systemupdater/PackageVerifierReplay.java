// SPDX-License-Identifier: MIT
package ai.eliza.systemupdater;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

/** Replays PackageVerifier.verify across compatible and cross-key/build-type OTA candidates. */
public final class PackageVerifierReplay {
    private static final String PRODUCT = "alpha_stallion_phone";
    private static final String DEVICE = "stallion";
    private static final byte[] PAYLOAD = {1, 2, 3, 4, 5, 6, 7, 8};

    private record Case(
            String name,
            String installedFingerprint,
            String installedType,
            String installedTags,
            String targetFingerprint,
            boolean expectAdmitted,
            String expectedError) {}

    private static final String TEST_SOURCE =
            "Alpha/alpha_stallion_phone/stallion:17/CP2A.260605.016/alpha_canonical_20261118_home:userdebug/test-keys";
    private static final String TEST_TARGET =
            "Alpha/alpha_stallion_phone/stallion:17/CP2A.260605.016/alpha_canonical_20261204_home:userdebug/test-keys";
    private static final String RELEASE_SOURCE =
            "Alpha/alpha_stallion_phone/stallion:17/CP2A.260605.016/alpha.1378.1:user/release-keys";
    private static final String RELEASE_TARGET =
            "Alpha/alpha_stallion_phone/stallion:17/CP2A.260605.016/alpha.1379.1:user/release-keys";
    private static final String USER_TEST_SOURCE =
            "Alpha/alpha_stallion_phone/stallion:17/CP2A.260605.016/alpha.1378.1:user/test-keys";
    private static final String USERDEBUG_RELEASE_SOURCE =
            "Alpha/alpha_stallion_phone/stallion:17/CP2A.260605.016/alpha.1378.1:userdebug/release-keys";
    private static final String DEV_KEYS_SOURCE =
            "Alpha/alpha_stallion_phone/stallion:17/CP2A.260605.016/alpha.1378.1:user/dev-keys";
    private static final String MALFORMED_TARGET =
            "Alpha/alpha_stallion_phone/stallion:17/CP2A.260605.016/alpha.1379.1";

    private static final String MISMATCH_ERROR =
            "OTA build type or signing keys do not match the installed build";
    private static final String INVALID_FINGERPRINT_ERROR = "Invalid build fingerprint";
    private static final String INCONSISTENT_INSTALLED_ERROR = "Installed build identity is inconsistent";

    private static final List<Case> CASES = List.of(
            new Case("same-release-keys", RELEASE_SOURCE, "user", "release-keys", RELEASE_TARGET, true, ""),
            new Case("same-test-keys", TEST_SOURCE, "userdebug", "test-keys", TEST_TARGET, true, ""),
            new Case("test-keys-to-release-keys", TEST_SOURCE, "userdebug", "test-keys", RELEASE_TARGET, false, MISMATCH_ERROR),
            new Case("release-keys-to-test-keys", RELEASE_SOURCE, "user", "release-keys", TEST_TARGET, false, MISMATCH_ERROR),
            new Case("same-type-different-keys", USER_TEST_SOURCE, "user", "test-keys", RELEASE_TARGET, false, MISMATCH_ERROR),
            new Case("different-type-same-keys", USERDEBUG_RELEASE_SOURCE, "userdebug", "release-keys", RELEASE_TARGET, false, MISMATCH_ERROR),
            new Case("dev-keys-to-release-keys", DEV_KEYS_SOURCE, "user", "dev-keys", RELEASE_TARGET, false, MISMATCH_ERROR),
            new Case("malformed-target-fingerprint", RELEASE_SOURCE, "user", "release-keys", MALFORMED_TARGET, false, INVALID_FINGERPRINT_ERROR),
            new Case("inconsistent-installed-build", TEST_SOURCE, "user", "release-keys", RELEASE_TARGET, false, INCONSISTENT_INSTALLED_ERROR),
            new Case("empty-installed-type-tags", RELEASE_SOURCE, "", "", RELEASE_TARGET, false, INCONSISTENT_INSTALLED_ERROR));

    private static byte[] hash(byte[] bytes) throws Exception {
        return MessageDigest.getInstance("SHA-256").digest(bytes);
    }

    private static void entry(ZipOutputStream zip, String name, byte[] bytes) throws IOException {
        zip.putNextEntry(new ZipEntry(name));
        zip.write(bytes);
        zip.closeEntry();
    }

    private static Path buildOta(Path directory, String postBuild) throws Exception {
        Path archive = directory.resolve("candidate.zip");
        String payloadHash = Base64.getEncoder().encodeToString(hash(PAYLOAD));
        try (var zip = new ZipOutputStream(Files.newOutputStream(archive))) {
            entry(zip, "META-INF/com/android/metadata", ("ota-type=AB\npre-device=" + DEVICE
                    + "\npost-build=" + postBuild
                    + "\npost-timestamp=2000\npost-security-patch-level=2026-12-01\n")
                    .getBytes(StandardCharsets.UTF_8));
            entry(zip, "payload_properties.txt", ("FILE_SIZE=" + PAYLOAD.length
                    + "\nMETADATA_SIZE=" + PAYLOAD.length
                    + "\nFILE_HASH=" + payloadHash
                    + "\nMETADATA_HASH=" + payloadHash + "\n").getBytes(StandardCharsets.UTF_8));
            entry(zip, "payload.bin", PAYLOAD);
        }
        return archive;
    }

    private static void check(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }

    private static String quote(String text) {
        return "\"" + text.replace("\\", "\\\\").replace("\"", "\\\"") + "\"";
    }

    public static void main(String[] args) throws Exception {
        Path root = Path.of(args[0]).toRealPath();
        byte[] cert = Files.readAllBytes(Path.of(args[1]));
        String certSha256 = HexFormat.of().formatHex(hash(cert));
        Path trust = root.resolve("otacerts.zip");
        try (var zip = new ZipOutputStream(Files.newOutputStream(trust))) {
            entry(zip, "releasekey.x509.pem", cert);
        }
        System.setProperty("fixture.enrolled", args[1]);
        System.setProperty("fixture.otacerts", trust.toString());

        for (Case testCase : CASES) {
            Path dir = Files.createDirectory(root.resolve(testCase.name())).toRealPath();
            File outputDir = new File(dir.toString()) {
                @Override public long getUsableSpace() { return 3L * 1024 * 1024 * 1024; }
            };
            Path archive = buildOta(dir, testCase.targetFingerprint());
            String archiveSha256 = HexFormat.of().formatHex(hash(Files.readAllBytes(archive)));
            long archiveLength = Files.size(archive);

            android.os.Build.TIME = 1000L * 1000L;
            android.os.Build.FINGERPRINT = testCase.installedFingerprint();
            android.os.Build.TYPE = testCase.installedType();
            android.os.Build.TAGS = testCase.installedTags();
            android.os.Build.VERSION.SECURITY_PATCH = "2026-11-01";

            Path scratch = PackageVerifier.reclaimExtractionScratch(dir);
            boolean admitted = false;
            String errorMessage = "";
            try {
                VerifiedPayload verified = PackageVerifier.verify(
                        archive.toFile(), outputDir, archiveSha256, archiveLength,
                        testCase.targetFingerprint(), 2000L, PRODUCT, DEVICE, certSha256, scratch);
                admitted = true;
                check(MessageDigest.isEqual(PAYLOAD, Files.readAllBytes(verified.file.toPath())),
                        testCase.name() + ": extracted payload bytes differ");
            } catch (IOException refused) {
                errorMessage = refused.getMessage() == null ? "" : refused.getMessage();
            }

            Path payloadPath = dir.resolve(archiveSha256 + ".payload");
            boolean payloadExtracted = Files.isRegularFile(payloadPath, LinkOption.NOFOLLOW_LINKS);
            boolean scratchClean = Files.notExists(scratch, LinkOption.NOFOLLOW_LINKS);

            check(admitted == testCase.expectAdmitted(),
                    testCase.name() + ": expected admitted=" + testCase.expectAdmitted() + ", got " + admitted + " (" + errorMessage + ")");
            check(payloadExtracted == testCase.expectAdmitted(),
                    testCase.name() + ": unexpected payloadExtracted=" + payloadExtracted);
            check(scratchClean, testCase.name() + ": scratch partial was left behind");
            check(errorMessage.equals(testCase.expectedError()),
                    testCase.name() + ": expected error " + quote(testCase.expectedError()) + ", got " + quote(errorMessage));

            System.out.printf(Locale.ROOT,
                    "{\"case\":%s,\"admitted\":%b,\"payloadExtracted\":%b,\"scratchClean\":%b,\"error\":%s}%n",
                    quote(testCase.name()), admitted, payloadExtracted, scratchClean, quote(errorMessage));
        }
    }
}
