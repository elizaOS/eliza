// SPDX-License-Identifier: MIT
package ai.eliza.systemupdater;

import android.util.AtomicFile;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.StandardOpenOption;
import java.util.ArrayList;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * One process owns the store; corrupt or unexpected state is never reset to IDLE. A missing base file means no
 * write ever committed, since AtomicFile replaces the base only by renaming a complete file over it.
 */
final class JournalStore {
    private static final int MAX_BYTES = 16384;
    private final AtomicFile file;

    JournalStore(File directory) { file = new AtomicFile(new File(directory, "journal.json")); }

    synchronized UpdateJournal read() throws IOException {
        try (FileInputStream input = file.openRead()) {
            byte[] data = input.readNBytes(MAX_BYTES + 1);
            if (data.length > MAX_BYTES) throw new IOException("Update journal exceeds bound");
            JSONObject value = new JSONObject(new String(data, StandardCharsets.UTF_8));
            int schema = value.getInt("schema");
            if (!((schema == 1 && value.length() == 6) || (schema == 3 && value.length() == 8)
                    || (schema == 4 && value.length() == 9) || (schema == 5 && value.length() == 10))) {
                throw new IOException("Unknown update journal format");
            }
            var recovered = new ArrayList<UpdateJournal.RecoveredCandidate>();
            if (schema >= 3) {
                JSONArray entries = value.getJSONArray("recovered");
                for (int i = 0; i < entries.length(); i++) {
                    JSONObject entry = entries.getJSONObject(i);
                    if (entry.length() != 3) throw new IOException("Unknown recovered candidate format");
                    recovered.add(new UpdateJournal.RecoveredCandidate(entry.getString("source"),
                            entry.getString("target"), entry.getString("sha256")));
                }
            }
            String spentFinishNonce = schema == 5 ? value.getString("spentFinishNonce") : "";
            if (schema == 5 && spentFinishNonce.isEmpty()) throw new IOException("Missing spent finish nonce");
            UpdateJournal.Phase phase = UpdateJournal.Phase.valueOf(value.getString("phase"));
            return new UpdateJournal(phase, value.getString("source"), value.getString("target"),
                    value.getString("sha256"), value.getString("boot"),
                    schema >= 3 ? value.getLong("targetTimestamp") : 0, recovered,
                    schema >= 4 ? value.getBoolean("withdrawn") : phase == UpdateJournal.Phase.RECOVERY_INTENT,
                    spentFinishNonce);
        } catch (FileNotFoundException absent) {
            if (file.getBaseFile().exists()) throw absent;
            return UpdateJournal.idle();
        } catch (JSONException | IllegalArgumentException malformed) {
            throw new IOException("Update journal needs review", malformed);
        }
    }

    /** Whether {@code journal} can be written at all, checked before an engine call whose outcome it must record. */
    static boolean fits(UpdateJournal journal) throws IOException {
        return encode(journal).length <= MAX_BYTES;
    }

    synchronized void write(UpdateJournal expected, UpdateJournal next) throws IOException {
        UpdateJournal current = read();
        if (!same(current, expected)) throw new IOException("Update state changed");
        byte[] bytes = encode(next);
        if (bytes.length > MAX_BYTES) throw new IOException("Update journal exceeds bound");
        FileOutputStream output = null;
        try {
            output = file.startWrite(); output.write(bytes); output.getFD().sync();
            file.finishWrite(output); output = null;
        } finally { if (output != null) file.failWrite(output); }
        syncDirectory(file.getBaseFile());
        if (!same(read(), next)) throw new IOException("Update journal write is unconfirmed");
    }

    /** AtomicFile syncs the file but not the rename; without this a power loss can bring back the previous state. */
    static void syncDirectory(File base) throws IOException {
        try (FileChannel directory = FileChannel.open(base.getParentFile().toPath(), StandardOpenOption.READ)) {
            directory.force(true);
        }
    }

    private static byte[] encode(UpdateJournal next) throws IOException {
        try {
            JSONObject value = new JSONObject();
            value.put("schema", next.spentFinishNonce.isEmpty() ? 4 : 5); value.put("phase", next.phase.name());
            if (!next.spentFinishNonce.isEmpty()) value.put("spentFinishNonce", next.spentFinishNonce);
            value.put("source", next.sourceBuild); value.put("target", next.targetBuild);
            value.put("sha256", next.packageSha256); value.put("boot", next.intentBoot);
            value.put("targetTimestamp", next.targetTimestamp);
            JSONArray recovered = new JSONArray();
            for (UpdateJournal.RecoveredCandidate candidate : next.recovered) {
                recovered.put(new JSONObject().put("source", candidate.source())
                        .put("target", candidate.target()).put("sha256", candidate.digest()));
            }
            value.put("recovered", recovered);
            value.put("withdrawn", next.withdrawn);
            return value.toString().getBytes(StandardCharsets.UTF_8);
        } catch (JSONException invalid) { throw new IOException("Cannot encode update journal", invalid); }
    }

    private static boolean same(UpdateJournal a, UpdateJournal b) {
        return a.phase == b.phase && a.sourceBuild.equals(b.sourceBuild)
                && a.targetBuild.equals(b.targetBuild) && a.packageSha256.equals(b.packageSha256)
                && a.intentBoot.equals(b.intentBoot) && a.targetTimestamp == b.targetTimestamp
                && a.recovered.equals(b.recovered) && a.withdrawn == b.withdrawn && a.spentFinishNonce.equals(b.spentFinishNonce);
    }
}
