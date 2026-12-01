// SPDX-License-Identifier: MIT
package ai.eliza.systemupdater;

import android.util.AtomicFile;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** One process owns the store; corrupt or unexpected state is never reset to IDLE. */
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
            if (!((schema == 1 && value.length() == 6) || (schema == 2 && value.length() == 7)
                    || (schema == 3 && value.length() == 8))) {
                throw new IOException("Unknown update journal format");
            }
            var recovered = new ArrayList<UpdateJournal.RecoveredCandidate>();
            if (schema == 3) {
                JSONArray entries = value.getJSONArray("recovered");
                for (int i = 0; i < entries.length(); i++) {
                    JSONObject entry = entries.getJSONObject(i);
                    if (entry.length() != 3) throw new IOException("Unknown recovered candidate format");
                    recovered.add(new UpdateJournal.RecoveredCandidate(entry.getString("source"),
                            entry.getString("target"), entry.getString("sha256")));
                }
            }
            return new UpdateJournal(UpdateJournal.Phase.valueOf(value.getString("phase")),
                    value.getString("source"), value.getString("target"),
                    value.getString("sha256"), value.getString("boot"),
                    schema >= 2 ? value.getLong("targetTimestamp") : 0, recovered);
        } catch (FileNotFoundException absent) {
            File directory = file.getBaseFile().getParentFile();
            String[] entries = directory.list();
            if (entries != null) {
                boolean journalExists = false;
                for (String name : entries) if (name.startsWith("journal.json")) journalExists = true;
                if (!journalExists) return UpdateJournal.idle();
            }
            throw absent;
        } catch (JSONException | IllegalArgumentException malformed) {
            throw new IOException("Update journal needs review", malformed);
        }
    }

    synchronized void write(UpdateJournal expected, UpdateJournal next) throws IOException {
        UpdateJournal current = read();
        if (!same(current, expected)) throw new IOException("Update state changed");
        final byte[] bytes;
        try {
            JSONObject value = new JSONObject();
            value.put("schema", 3); value.put("phase", next.phase.name());
            value.put("source", next.sourceBuild); value.put("target", next.targetBuild);
            value.put("sha256", next.packageSha256); value.put("boot", next.intentBoot);
            value.put("targetTimestamp", next.targetTimestamp);
            JSONArray recovered = new JSONArray();
            for (UpdateJournal.RecoveredCandidate candidate : next.recovered) {
                recovered.put(new JSONObject().put("source", candidate.source())
                        .put("target", candidate.target()).put("sha256", candidate.digest()));
            }
            value.put("recovered", recovered);
            bytes = value.toString().getBytes(StandardCharsets.UTF_8);
        } catch (JSONException invalid) { throw new IOException("Cannot encode update journal", invalid); }
        if (bytes.length > MAX_BYTES) throw new IOException("Update journal exceeds bound");
        FileOutputStream output = null;
        try {
            output = file.startWrite(); output.write(bytes); output.getFD().sync();
            file.finishWrite(output); output = null;
        } finally { if (output != null) file.failWrite(output); }
        if (!same(read(), next)) throw new IOException("Update journal write is unconfirmed");
    }

    private static boolean same(UpdateJournal a, UpdateJournal b) {
        return a.phase == b.phase && a.sourceBuild.equals(b.sourceBuild)
                && a.targetBuild.equals(b.targetBuild) && a.packageSha256.equals(b.packageSha256)
                && a.intentBoot.equals(b.intentBoot) && a.targetTimestamp == b.targetTimestamp
                && a.recovered.equals(b.recovered);
    }
}
