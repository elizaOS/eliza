// SPDX-License-Identifier: MIT
package ai.eliza.systemupdater;

import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.Signature;
import java.util.Arrays;
import java.util.Base64;
import java.util.HexFormat;
import org.json.JSONArray;
import org.json.JSONObject;

public final class OwnerResolutionReplay {
    public static void main(String[] args) throws Exception {
        byte[] bytes = Files.readAllBytes(Path.of(args[3]));
        OwnerResolution request = OwnerResolution.parse(bytes);
        require(Arrays.equals(request.bytes(), bytes), "native transcript differs");
        UpdateJournal pending = UpdateJournal.idle().download(request.device.installed(), request.target, request.digest)
                .verified(request.device.installed(), request.target, request.digest, request.timestamp)
                .applyIntent(request.device.boot(), true).applying(request.device.boot())
                .completedApply(request.device.boot(), true, 0);
        require(request.isCurrent(pending, request.device, request.timestamp), "request is not current");
        require(!request.isCurrent(pending, request.device, request.expires + 1), "expired request admitted");
        OwnerResolution.Device another = new OwnerResolution.Device(request.device.product(), request.device.device(),
                "1000000000000000", request.device.boot(), request.device.installed());
        require(!request.matches(pending, another), "other device admitted");
        require(!request.matches(pending.reconcile(request.device.installed(), "boot-24"), request.device),
                "old boot admitted");
        require(!request.matches(new UpdateJournal(pending.phase, pending.sourceBuild, pending.targetBuild,
                pending.packageSha256, "boot-24", pending.targetTimestamp), request.device), "other applied boot admitted");
        UpdateJournal wrong = new UpdateJournal(pending.phase, pending.sourceBuild, pending.targetBuild,
                "a".repeat(64), pending.intentBoot, pending.targetTimestamp);
        require(!request.matches(wrong, request.device), "other payload admitted");

        KeyStore custody = KeyStore.getInstance("PKCS12");
        char[] password = "fixture-pass".toCharArray();
        try (InputStream stream = Files.newInputStream(Path.of(args[1]))) { custody.load(stream, password); }
        byte[] certificate = custody.getCertificate("fixture").getEncoded();
        String pin = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(certificate));
        String enrolledCertificate = Base64.getEncoder().encodeToString(certificate);
        Signature signer = Signature.getInstance("SHA256withRSA");
        signer.initSign((PrivateKey) custody.getKey("fixture", password));
        signer.update(bytes);
        byte[] signature = signer.sign();
        var key = OwnerResolution.enrolledKey(enrolledCertificate, pin);
        require(request.signedBy(key, signature), "enrolled signature refused");
        try {
            OwnerResolution.enrolledKey(enrolledCertificate, "0".repeat(64));
            throw new AssertionError("unreviewed key admitted");
        } catch (GeneralSecurityException refused) { }
        OwnerResolution recovery = new OwnerResolution(OwnerResolution.Action.RECOVER_WITHDRAWN,
                request.device, request.target, request.digest, request.timestamp, OwnerResolution.Offer.NONE,
                request.nonce, request.expires);
        require(!recovery.signedBy(key, signature), "finish signature authorized recovery");
        signer.initSign((PrivateKey) custody.getKey("fixture", password));
        signer.update(recovery.bytes());
        require(recovery.signedBy(key, signer.sign()), "owner recovery refused");

        UpdateJournal intent = pending.recoveryIntent(request.device.boot());
        require(!recovery.matches(intent, request.device), "recovery replay admitted");
        require(intent.reconcile(request.device.installed(), request.device.boot()).phase == UpdateJournal.Phase.UNKNOWN,
                "interrupted reset was assumed to succeed");
        UpdateJournal retained = intent.sourceRetained(request.device.installed(), request.device.boot());
        require(retained.phase == UpdateJournal.Phase.SOURCE_RETAINED && retained.targetBuild.equals(request.target)
                && retained.packageSha256.equals(request.digest), "recovery discarded the applied identity");
        require(!request.matches(pending.rebootIntent(true, true), request.device), "restart replay admitted");

        Path data = Files.createDirectories(Path.of(args[0]));
        Files.writeString(data.resolve("journal.json"), new JSONObject().put("schema", 3).put("phase", intent.phase.name())
                .put("source", intent.sourceBuild).put("target", intent.targetBuild).put("sha256", intent.packageSha256)
                .put("boot", intent.intentBoot).put("targetTimestamp", intent.targetTimestamp)
                .put("recovered", new JSONArray()).toString());
        JournalStore store = new JournalStore(data.toFile());
        store.write(intent, retained);
        String source = request.device.installed();
        UpdateJournal saved = new JournalStore(data.toFile()).read().reconcile(source, "boot-24");
        UpdateJournal replacement = saved.download(source, request.replacement.fingerprint(), request.replacement.digest());
        store.write(saved, replacement);
        store.write(replacement, replacement.cancelUnapplied());
        UpdateJournal reopened = new JournalStore(data.toFile()).read();
        require(reopened.recoveredCandidate(source, request.target, request.digest), "withdrawal lost after offer churn");
        require(!reopened.recoveredCandidate(source, request.target, request.replacement.digest())
                && !reopened.recoveredCandidate(request.replacement.fingerprint(), request.target, request.digest),
                "withdrawal crossed package or baseline");
        try {
            reopened.download(source, request.target, request.digest);
            throw new AssertionError("recovered update applied again after offer churn");
        } catch (IllegalStateException refused) { }

        String next = request.replacement.fingerprint(), digest = request.replacement.digest();
        UpdateJournal advanced = reopened.download(source, next, digest).verified(source, next, digest, request.replacement.timestamp())
                .applyIntent("boot-24", true).applying("boot-24").completedApply("boot-24", true, 0)
                .rebootIntent(true, true).reconcile(next, "boot-25");
        require(advanced.phase == UpdateJournal.Phase.COMPLETE && advanced.recovered.isEmpty(),
                "different authorized update did not clear the retained baseline");
        Files.writeString(Path.of(args[2]), new JSONObject().put("verified", true)
                .put("recovered", retained.phase.name()).put("newer", advanced.phase.name()).toString());
    }

    private static void require(boolean passed, String message) {
        if (!passed) throw new AssertionError(message);
    }
}
