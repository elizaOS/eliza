// SPDX-License-Identifier: MIT
package ai.eliza.systemupdater;

import android.util.AtomicFile;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.util.Arrays;

/** The one pending owner request and, for a finish, its verified signature. The journal holds any withdrawal. */
final class OwnerResolutionStore {
    record Pending(OwnerResolution challenge, byte[] signature, long expiresElapsed) {
        boolean approved() { return signature.length != 0; }
    }

    private record Stored(Pending pending, boolean withdrawn) {}

    @FunctionalInterface
    interface DeviceReader { OwnerResolution.Device read() throws IOException; }

    private final AtomicFile file;
    private final AtomicFile inlineWithdrawalFile;

    OwnerResolutionStore(File directory) {
        file = new AtomicFile(new File(directory, "owner-resolution.v2"));
        inlineWithdrawalFile = new AtomicFile(new File(directory, "owner-resolution.v1"));
    }

    UpdateJournal readJournal(JournalStore journal, DeviceReader device) throws IOException {
        UpdateJournal current = journal.read();
        if (current.phase != UpdateJournal.Phase.REBOOT_READY) return current;
        Stored inline = read(inlineWithdrawalFile, true);
        if (inline == null || !inline.withdrawn()) return current;
        OwnerResolution challenge = inline.pending().challenge();
        if (!challenge.matchesCandidate(current)) return current;
        OwnerResolution.Device observed = device.read();
        OwnerResolution.Device enrolled = challenge.device;
        if (!enrolled.boot().equals(current.intentBoot) || !enrolled.product().equals(observed.product())
                || !enrolled.device().equals(observed.device()) || !enrolled.id().equals(observed.id())) {
            throw new IOException("Retained owner withdrawal needs review");
        }
        UpdateJournal withdrawn = current.retainUnscopedWithdrawal(observed.installed(), observed.boot());
        if (withdrawn != current) journal.write(current, withdrawn);
        return withdrawn;
    }

    Pending read() throws IOException {
        Stored current = read(file, false);
        if (current != null) return current.pending();
        Stored inline = read(inlineWithdrawalFile, true);
        return inline == null || inline.withdrawn() ? null : inline.pending();
    }

    private static Stored read(AtomicFile file, boolean hasInlineWithdrawal) throws IOException {
        try (DataInputStream input = new DataInputStream(file.openRead())) {
            byte[] challenge = readBytes(input, OwnerResolution.MAX_CHALLENGE_BYTES);
            byte[] signature = readBytes(input, OwnerResolution.MAX_SIGNATURE_BYTES);
            long expiresElapsed = input.readLong();
            int withdrawal = hasInlineWithdrawal ? input.readUnsignedByte() : 0;
            if (withdrawal > 1 || input.read() != -1) throw new IOException("Invalid owner decision");
            if (challenge.length == 0) {
                if (signature.length != 0 || expiresElapsed != 0 || withdrawal != 0) throw new IOException("Invalid empty owner decision");
                return new Stored(null, false);
            }
            OwnerResolution request = OwnerResolution.parse(challenge);
            if (expiresElapsed <= 0 || (withdrawal != 0 && request.action != OwnerResolution.Action.RECOVER_WITHDRAWN)) {
                throw new IOException("Invalid owner decision");
            }
            return new Stored(new Pending(request, signature, expiresElapsed), withdrawal != 0);
        } catch (FileNotFoundException absent) {
            if (!Files.notExists(file.getBaseFile().toPath(), LinkOption.NOFOLLOW_LINKS)) throw absent;
            return null;
        } catch (IllegalArgumentException malformed) {
            throw new IOException("Owner decision needs review", malformed);
        }
    }

    void write(Pending pending) throws IOException {
        byte[] challenge = pending == null ? new byte[0] : pending.challenge().bytes();
        byte[] signature = pending == null ? new byte[0] : pending.signature();
        FileOutputStream streaming = file.startWrite();
        try {
            DataOutputStream output = new DataOutputStream(streaming);
            output.writeInt(challenge.length);
            output.write(challenge);
            output.writeInt(signature.length);
            output.write(signature);
            output.writeLong(pending == null ? 0 : pending.expiresElapsed());
            output.flush();
            streaming.getFD().sync();
            file.finishWrite(streaming);
            streaming = null;
        } finally {
            if (streaming != null) file.failWrite(streaming);
        }
        JournalStore.syncDirectory(file.getBaseFile());
        Stored record = read(file, false);
        if (record == null) throw new IOException("Owner decision write is missing");
        Pending saved = record.pending();
        if (pending == null ? saved != null : saved == null || pending.expiresElapsed() != saved.expiresElapsed()
                || !Arrays.equals(challenge, saved.challenge().bytes())
                || !Arrays.equals(signature, saved.signature())) throw new IOException("Owner decision write is unconfirmed");
    }

    private static byte[] readBytes(DataInputStream input, int maximum) throws IOException {
        int length = input.readInt();
        if (length < 0 || length > maximum) throw new IOException("Owner decision exceeds its size bound");
        byte[] bytes = input.readNBytes(length);
        if (bytes.length != length) throw new IOException("Incomplete owner decision");
        return bytes;
    }
}
