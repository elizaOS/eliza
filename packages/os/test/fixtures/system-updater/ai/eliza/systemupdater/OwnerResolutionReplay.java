// SPDX-License-Identifier: MIT
package ai.eliza.systemupdater;

import java.io.DataOutputStream;
import java.io.IOException;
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
        require(request.isCurrent(pending, request.device, request.expires - 2 * OwnerResolution.VALID_SECONDS),
                "a wall clock stepped back refused the device's own request");
        UpdateJournal untimed = new UpdateJournal(pending.phase, pending.sourceBuild, pending.targetBuild,
                pending.packageSha256, pending.intentBoot);
        require(new OwnerResolution(OwnerResolution.Action.RECOVER_WITHDRAWN, request.device, request.target, request.digest,
                0, OwnerResolution.Offer.NONE, request.nonce, request.expires).isCurrent(untimed, request.device, request.timestamp),
                "an applied update recorded without a timestamp cannot be resolved");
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
        byte[] recoverySignature = signer.sign();
        require(recovery.signedBy(key, recoverySignature), "owner recovery refused");

        String boot = request.device.boot(), installed = request.device.installed();
        require(pending.rebootIntent(true, true).reconcile(installed, boot).phase == UpdateJournal.Phase.REBOOT_READY,
                "a restart intent that never restarted stayed fenced");
        refused(() -> pending.recoveryIntent(boot), "recovery ran without a recorded withdrawal");
        UpdateJournal withdrawn = pending.ownerWithdrawal(boot);
        require(withdrawn.withdrawn && withdrawn.ownerWithdrawal(boot) == withdrawn, "withdrawal is not recorded once");
        refused(() -> withdrawn.rebootIntent(true, true), "a withdrawn update restarted");
        require(withdrawn.reconcile(installed, "boot-24").phase == UpdateJournal.Phase.RECOVERY_INTENT,
                "a withdrawn update found on its source after a restart was not recovered");
        UpdateJournal intent = withdrawn.recoveryIntent(boot);
        require(!recovery.matches(intent, request.device), "recovery replay admitted");
        require(intent.reconcile(installed, boot) == intent && intent.reconcile(installed, "boot-24").phase
                == UpdateJournal.Phase.RECOVERY_INTENT, "an interrupted reset was assumed to have run");
        UpdateJournal retained = intent.sourceRetained(installed);
        require(retained.phase == UpdateJournal.Phase.SOURCE_RETAINED && retained.targetBuild.equals(request.target)
                && retained.packageSha256.equals(request.digest) && retained.withdrawn, "recovery discarded the applied identity");
        require(!request.matches(pending.rebootIntent(true, true), request.device), "restart replay admitted");
        var crowded = new java.util.ArrayList<UpdateJournal.RecoveredCandidate>();
        for (int i = 0; i < 32; i++) crowded.add(new UpdateJournal.RecoveredCandidate(installed, "x".repeat(500) + i, request.digest));
        require(!JournalStore.fits(new UpdateJournal(UpdateJournal.Phase.RECOVERY_INTENT, installed, request.target,
                request.digest, boot, request.timestamp, crowded, true)), "an unrecordable recovery was admitted");

        Path data = Files.createDirectories(Path.of(args[0]));
        inlineWithdrawalDecisions(data, pending, request, signature, recovery, recoverySignature);
        Path interrupted = Files.createDirectories(data.resolve("interrupted"));
        Files.writeString(interrupted.resolve("journal.json.new"), "{\"schema\":4,\"phase\":\"DOWNLOADING\"");
        require(new JournalStore(interrupted.toFile()).read().phase == UpdateJournal.Phase.IDLE,
                "an uncommitted first write wedged the journal");
        writeSchemaThree(data, intent);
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

    private static void inlineWithdrawalDecisions(Path data, UpdateJournal ready, OwnerResolution finish, byte[] finishSignature,
            OwnerResolution recovery, byte[] recoverySignature) throws Exception {
        OwnerResolution.Device device = recovery.device;
        Path signed = Files.createDirectory(data.resolve("inline-signed-withdrawal"));
        writeSchemaThree(signed, ready);
        writeInlineDecision(signed, recovery, recoverySignature, 1, true);
        JournalStore signedJournal = new JournalStore(signed.toFile());
        UpdateJournal held = new OwnerResolutionStore(signed.toFile()).readJournal(signedJournal, () -> device);
        require(held.withdrawn && held.phase == UpdateJournal.Phase.REBOOT_READY && signedJournal.read().withdrawn,
                "an accepted inline withdrawal was not durably held");
        refused(() -> held.rebootIntent(true, true), "an accepted inline withdrawal admitted restart");

        Path unsigned = Files.createDirectory(data.resolve("inline-reexported-withdrawal"));
        writeSchemaThree(unsigned, ready);
        writeInlineDecision(unsigned, recovery, new byte[0], 1, true);
        JournalStore unsignedJournal = new JournalStore(unsigned.toFile());
        var unsignedOwner = new OwnerResolutionStore(unsigned.toFile());
        UpdateJournal exported = unsignedOwner.readJournal(unsignedJournal, () -> device);
        require(exported.withdrawn && unsignedOwner.read() == null, "re-export discarded or reopened the inline withdrawal");
        OwnerResolution.Device later = new OwnerResolution.Device(device.product(), device.device(), device.id(),
                "boot-24", device.installed());
        UpdateJournal review = new OwnerResolutionStore(unsigned.toFile()).readJournal(unsignedJournal, () -> later);
        require(review.withdrawn && review.phase == UpdateJournal.Phase.UNKNOWN && unsignedJournal.read().phase == review.phase,
                "an inline hold authorized an unconfirmed reset after a later boot");

        Path finishOnly = Files.createDirectory(data.resolve("inline-finish"));
        writeSchemaThree(finishOnly, ready);
        writeInlineDecision(finishOnly, finish, finishSignature, Long.MAX_VALUE, false);
        var finishOwner = new OwnerResolutionStore(finishOnly.toFile());
        require(!finishOwner.readJournal(new JournalStore(finishOnly.toFile()), () -> device).withdrawn,
                "an inline finish approved a withdrawal");
        var pendingFinish = finishOwner.read();
        require(pendingFinish != null && pendingFinish.approved() && pendingFinish.challenge().matches(ready, device)
                && Arrays.equals(pendingFinish.signature(), finishSignature), "an existing approved finish was lost");
        finishOwner.write(null);
        require(new OwnerResolutionStore(finishOnly.toFile()).read() == null, "a consumed inline finish was replayed");

        Path unrelated = Files.createDirectory(data.resolve("inline-withdrawal-for-another-package"));
        writeSchemaThree(unrelated, new UpdateJournal(ready.phase, ready.sourceBuild, ready.targetBuild,
                "a".repeat(64), ready.intentBoot, ready.targetTimestamp));
        writeInlineDecision(unrelated, recovery, recoverySignature, 1, true);
        require(!new OwnerResolutionStore(unrelated.toFile()).readJournal(new JournalStore(unrelated.toFile()), () -> device).withdrawn,
                "an inline withdrawal crossed its package identity");

        Path bad = Files.createDirectory(data.resolve("unreadable-inline-decision"));
        writeSchemaThree(bad, ready);
        Files.write(bad.resolve("owner-resolution.v1"), new byte[]{0, 0});
        try {
            new OwnerResolutionStore(bad.toFile()).readJournal(new JournalStore(bad.toFile()), () -> device);
            throw new AssertionError("an unreadable inline decision cleared restart admission");
        } catch (IOException refused) { }
    }

    private static void writeSchemaThree(Path directory, UpdateJournal journal) throws IOException {
        Files.writeString(directory.resolve("journal.json"), new JSONObject().put("schema", 3).put("phase", journal.phase.name())
                .put("source", journal.sourceBuild).put("target", journal.targetBuild).put("sha256", journal.packageSha256)
                .put("boot", journal.intentBoot).put("targetTimestamp", journal.targetTimestamp)
                .put("recovered", new JSONArray()).toString());
    }

    private static void writeInlineDecision(Path directory, OwnerResolution challenge, byte[] signature, long elapsed, boolean withdrawn)
            throws IOException {
        try (var output = new DataOutputStream(Files.newOutputStream(directory.resolve("owner-resolution.v1")))) {
            byte[] bytes = challenge.bytes();
            output.writeInt(bytes.length);
            output.write(bytes);
            output.writeInt(signature.length);
            output.write(signature);
            output.writeLong(elapsed);
            output.writeBoolean(withdrawn);
        }
    }

    private static void refused(Runnable step, String message) {
        try { step.run(); } catch (IllegalStateException expected) { return; }
        throw new AssertionError(message);
    }

    private static void require(boolean passed, String message) {
        if (!passed) throw new AssertionError(message);
    }
}
