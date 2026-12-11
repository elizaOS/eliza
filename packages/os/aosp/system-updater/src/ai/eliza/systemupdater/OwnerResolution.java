// SPDX-License-Identifier: MIT
package ai.eliza.systemupdater;

import java.nio.charset.StandardCharsets;
import java.io.ByteArrayInputStream;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.Signature;
import java.security.cert.CertificateFactory;
import java.security.interfaces.RSAPublicKey;
import java.util.Base64;
import java.util.HexFormat;

final class OwnerResolution {
    static final int MAX_CHALLENGE_BYTES = 2048;
    static final int MAX_SIGNATURE_BYTES = 1024;
    static final int VALID_SECONDS = 3600;
    private static final String DOMAIN = "eliza-os-applied-candidate-resolution/v1";
    private static final String ENGINE = "UPDATED_NEED_REBOOT";

    enum Action {
        FINISH_SUPERSEDED("finish-superseded"), RECOVER_WITHDRAWN("recover-withdrawn");
        final String wire;
        Action(String wire) { this.wire = wire; }
        static Action parse(String wire) {
            for (Action action : values()) if (action.wire.equals(wire)) return action;
            throw new IllegalArgumentException("Unknown owner decision");
        }
    }

    record Device(String product, String device, String id, String boot, String installed) {}
    record Offer(String fingerprint, String digest, long timestamp) {
        static final Offer NONE = new Offer("-", "-", 0);
    }

    final Action action;
    final Device device;
    final String target;
    final String digest;
    final long timestamp;
    final Offer replacement;
    final String nonce;
    final long expires;

    OwnerResolution(Action action, Device device, String target, String digest, long timestamp,
                    Offer replacement, String nonce, long expires) {
        if (!name(device.product()) || !name(device.device()) || !device.id().matches("[0-9a-f]{16}")
                || !device.boot().matches("boot-[1-9][0-9]{0,9}") || !fingerprint(device.installed())
                || !fingerprint(target) || device.installed().equals(target) || !hex(digest) || timestamp < 0
                || !hex(nonce) || expires <= 0 || (action == Action.RECOVER_WITHDRAWN && !Offer.NONE.equals(replacement))
                || (action == Action.FINISH_SUPERSEDED && (!fingerprint(replacement.fingerprint())
                    || replacement.fingerprint().equals(target) || replacement.fingerprint().equals(device.installed())
                    || !hex(replacement.digest()) || replacement.digest().equals(digest)
                    || replacement.timestamp() <= timestamp))) {
            throw new IllegalArgumentException("Invalid applied-candidate decision");
        }
        this.action = action; this.device = device; this.target = target; this.digest = digest;
        this.timestamp = timestamp; this.replacement = replacement; this.nonce = nonce; this.expires = expires;
    }

    byte[] bytes() {
        return String.join("\n", DOMAIN, action.wire, device.product(), device.device(), device.id(), device.boot(),
                device.installed(), target, digest, Long.toString(timestamp), ENGINE, replacement.fingerprint(),
                replacement.digest(), Long.toString(replacement.timestamp()), nonce, Long.toString(expires), "")
                .getBytes(StandardCharsets.US_ASCII);
    }

    static OwnerResolution parse(byte[] bytes) {
        if (bytes.length == 0 || bytes.length > MAX_CHALLENGE_BYTES) throw new IllegalArgumentException("Invalid decision size");
        String[] fields = new String(bytes, StandardCharsets.US_ASCII).split("\n", -1);
        if (fields.length != 17 || !DOMAIN.equals(fields[0]) || !ENGINE.equals(fields[10]) || !fields[16].isEmpty()) {
            throw new IllegalArgumentException("Invalid decision header");
        }
        OwnerResolution request = new OwnerResolution(Action.parse(fields[1]),
                new Device(fields[2], fields[3], fields[4], fields[5], fields[6]),
                fields[7], fields[8], number(fields[9]), new Offer(fields[11], fields[12], number(fields[13])),
                fields[14], number(fields[15]));
        if (!java.util.Arrays.equals(bytes, request.bytes())) throw new IllegalArgumentException("Noncanonical decision");
        return request;
    }

    boolean isCurrent(UpdateJournal journal, Device observed, long now) {
        return now > 0 && expires >= now && matches(journal, observed);
    }

    boolean matches(UpdateJournal journal, Device observed) {
        return device.equals(observed) && device.boot().equals(journal.intentBoot) && matchesCandidate(journal)
                && (action != Action.FINISH_SUPERSEDED || !nonce.equals(journal.spentFinishNonce));
    }

    boolean matchesCandidate(UpdateJournal journal) {
        return journal.phase == UpdateJournal.Phase.REBOOT_READY && device.installed().equals(journal.sourceBuild)
                && target.equals(journal.targetBuild) && digest.equals(journal.packageSha256) && timestamp == journal.targetTimestamp;
    }

    boolean signedBy(PublicKey key, byte[] signature) throws GeneralSecurityException {
        if (!(key instanceof RSAPublicKey rsa) || rsa.getModulus().bitLength() < 2048
                || signature.length > MAX_SIGNATURE_BYTES || signature.length != (rsa.getModulus().bitLength() + 7) / 8) return false;
        Signature verifier = Signature.getInstance("SHA256withRSA");
        verifier.initVerify(key);
        verifier.update(bytes());
        return verifier.verify(signature);
    }

    static PublicKey enrolledKey(String certificate, String expectedDigest) throws GeneralSecurityException {
        if (certificate.isEmpty() || certificate.length() > 16384 || !hex(expectedDigest)) {
            throw new GeneralSecurityException("The owner certificate is not enrolled");
        }
        byte[] encoded;
        try { encoded = Base64.getDecoder().decode(certificate); }
        catch (IllegalArgumentException invalid) { throw new GeneralSecurityException("Invalid owner certificate", invalid); }
        if (!HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(encoded)).equals(expectedDigest)) {
            throw new GeneralSecurityException("The owner certificate differs from the enrolled OTA identity");
        }
        return CertificateFactory.getInstance("X.509").generateCertificate(new ByteArrayInputStream(encoded)).getPublicKey();
    }

    private static long number(String value) {
        if (!value.matches("0|[1-9][0-9]{0,15}")) throw new IllegalArgumentException("Invalid timestamp");
        long number = Long.parseLong(value);
        if (number > 9_007_199_254_740_991L) throw new IllegalArgumentException("Invalid timestamp");
        return number;
    }

    private static boolean hex(String value) { return value.matches("[0-9a-f]{64}"); }
    private static boolean name(String value) { return value.matches("[A-Za-z0-9._-]{1,128}"); }
    private static boolean fingerprint(String value) { return value.matches("[A-Za-z0-9._/+:-]{1,512}"); }
}
