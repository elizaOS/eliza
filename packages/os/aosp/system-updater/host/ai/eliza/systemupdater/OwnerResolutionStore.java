// SPDX-License-Identifier: MIT
package ai.eliza.systemupdater;

import android.util.AtomicFile;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.util.Arrays;

final class OwnerResolutionStore {
    record Pending(OwnerResolution challenge, byte[] signature, long expiresElapsed, boolean withdrawn) {
        boolean approved() { return signature.length != 0; }
    }

    private final AtomicFile file;

    OwnerResolutionStore(File directory) { file = new AtomicFile(new File(directory, "owner-resolution.v1")); }

    Pending read() throws IOException {
        try (DataInputStream input = new DataInputStream(file.openRead())) {
            byte[] challenge = readBytes(input, OwnerResolution.MAX_CHALLENGE_BYTES);
            byte[] signature = readBytes(input, OwnerResolution.MAX_SIGNATURE_BYTES);
            long expiresElapsed = input.readLong();
            boolean withdrawn = input.readBoolean();
            if (input.read() != -1 || (challenge.length == 0 ? signature.length != 0 || expiresElapsed != 0 || withdrawn : expiresElapsed <= 0)) {
                throw new IOException("Invalid owner decision");
            }
            return challenge.length == 0 ? null : new Pending(OwnerResolution.parse(challenge), signature, expiresElapsed, withdrawn);
        } catch (FileNotFoundException absent) {
            File base = file.getBaseFile();
            String[] entries = base.getParentFile().list();
            if (entries != null && Arrays.stream(entries).noneMatch(name -> name.startsWith(base.getName()))) return null;
            throw absent;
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
            output.writeBoolean(pending != null && pending.withdrawn());
            output.flush();
            streaming.getFD().sync();
            file.finishWrite(streaming);
            streaming = null;
        } finally {
            if (streaming != null) file.failWrite(streaming);
        }
        Pending saved = read();
        if (pending == null ? saved != null : saved == null || pending.expiresElapsed() != saved.expiresElapsed()
                || pending.withdrawn() != saved.withdrawn() || !Arrays.equals(challenge, saved.challenge().bytes())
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
