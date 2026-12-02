// SPDX-License-Identifier: MIT
package ai.eliza.systemupdater;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.Locale;
import java.util.concurrent.CompletableFuture;

public final class StorageReplay {
    private static final long PAYLOAD_SIZE = 4096;
    private static final byte[] ARCHIVE = "Retained fixture archive".getBytes(StandardCharsets.UTF_8);
    private static final String DIGEST = digest(ARCHIVE);

    static final class Context {
        final File directory;
        String message = "";
        int posts, schedules, finishes, writes;

        Context(Path directory) { this.directory = directory.toFile(); }
        File getFilesDir() { return directory; }
    }

    static final class Run {
        final int job = 1;
        final Runnable finished;
        final CompletableFuture<Void> task = new CompletableFuture<>();
        boolean stopped, applying, resetting, verifying = true;

        Run(Context context) { finished = () -> context.finishes++; }
    }

    static final class Handler {
        final Context context;
        Handler(Context context) { this.context = context; }
        void post(Runnable finished) { context.posts++; finished.run(); }
    }

    static final class Log {
        static void w(String tag, String message, Exception error) { }
    }

    static final class SystemUpdateJob {
        static void schedule(Context context, boolean requested, boolean immediate) { context.schedules++; }
    }

    static final class UpdateChannel {
        static final class DownloadDeferred extends IOException { }
    }

    static final class JournalStore {
        static Context context;
        final Path path;

        JournalStore(File directory) { path = directory.toPath().resolve("journal.fixture"); }

        UpdateJournal read() throws IOException {
            String[] fields = Files.readString(path).split("\n", -1);
            return new UpdateJournal(UpdateJournal.Phase.valueOf(fields[0]),
                    fields[1], fields[2], fields[3], fields[4]);
        }

        void write(UpdateJournal expected, UpdateJournal next) throws IOException {
            require(Files.readString(path).equals(encode(expected)), "Journal preimage changed");
            seed(next);
            context.writes++;
        }

        void seed(UpdateJournal next) throws IOException { Files.writeString(path, encode(next)); }

        private static String encode(UpdateJournal journal) {
            return String.join("\n", journal.phase.name(), journal.sourceBuild, journal.targetBuild,
                    journal.packageSha256, journal.intentBoot);
        }
    }

    private final String name;
    private final Context context;
    private final UpdateRunner runner;
    private final JournalStore store;
    private final Path archive;
    private Run run;
    private boolean storageReady = true;

    private StorageReplay(Path root, String name) throws IOException {
        this.name = name;
        Path directory = Files.createDirectory(root.resolve(name));
        context = new Context(directory);
        JournalStore.context = context;
        runner = new UpdateRunner(context);
        store = new JournalStore(context.directory);
        store.seed(UpdateJournal.idle());
        archive = directory.resolve(DIGEST + ".zip");
        Files.write(archive, ARCHIVE);
        observe("init");
    }

    private static void require(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }

    private static String digest(byte[] bytes) {
        try { return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes)); }
        catch (GeneralSecurityException unavailable) { throw new AssertionError(unavailable); }
    }

    private void observe(String action) throws IOException {
        require(digest(Files.readAllBytes(archive)).equals(DIGEST), "Retained archive changed");
        System.out.printf(Locale.ROOT,
                "{\"case\":\"%s\",\"action\":\"%s\",\"phase\":\"%s\",\"active\":%b,\"journalWrites\":%d,"
                + "\"finishes\":%d,\"scheduleCalls\":%d,\"status\":\"%s\"}%n",
                name, action, store.read().phase.name(), runner.active != null, context.writes,
                context.finishes, context.schedules, context.message);
    }

    private void start() throws IOException {
        run = new Run(context);
        runner.active = run;
        observe("start");
    }

    private void download() throws IOException {
        store.seed(store.read().download("source", "target", DIGEST));
        observe("download");
    }

    private void stop() throws IOException {
        require(runner.stop(run.job) && run.task.isCancelled(), "Pre-apply cancellation was not observed");
        observe("stop");
    }

    private IOException measure(long size) {
        File destination = new File(context.directory, DIGEST + ".payload");
        require(!destination.exists(), "Fixture unexpectedly has an extracted payload");
        try { PackageVerifier.requirePayloadSpace(context.directory, destination, size); }
        catch (IOException refused) { return refused; }
        return null;
    }

    private IOException refusal() {
        IOException refused = measure(Math.addExact(context.directory.getUsableSpace(), PAYLOAD_SIZE));
        require(refused instanceof PackageVerifier.StorageDeferred, "The real filesystem storage guard did not refuse");
        return refused;
    }

    private void verify() throws IOException {
        require(measure(PAYLOAD_SIZE) == null, "Host needs at least 2 GiB usable space for the ready control");
        if (!storageReady) {
            storageReady = true;
            observe("storage");
        }
        UpdateJournal journal = store.read();
        if (journal.phase == UpdateJournal.Phase.DOWNLOADING) store.seed(journal.verified("source", "target", DIGEST));
        observe("verify");
    }

    private void defer(String outcome) throws IOException {
        IOException refused = refusal();
        storageReady = false;
        observe("storage");
        runner.report(run, refused);
        observe(outcome);
    }

    private static void recovery(Path root, String name, boolean previouslyVerified) throws IOException {
        StorageReplay fixture = new StorageReplay(root, name);
        fixture.start();
        fixture.download();
        if (previouslyVerified) {
            fixture.verify();
            fixture.stop();
            fixture.start();
        }
        fixture.defer("deferStorage");
        fixture.start();
        fixture.verify();
    }

    public static void main(String[] args) throws IOException {
        Path root = Path.of(args[0]);
        recovery(root, "downloading-deferral", false);
        recovery(root, "verified-deferral", true);
        StorageReplay stopped = new StorageReplay(root, "stopped-deferral");
        stopped.start();
        stopped.download();
        stopped.stop();
        stopped.defer("observe");
        StorageReplay rejected = new StorageReplay(root, "trust-rejection");
        rejected.start();
        rejected.download();
        rejected.defer("deferStorage");
        rejected.start();
        require(rejected.measure(PAYLOAD_SIZE) == null, "Capacity guard should now admit the candidate");
        rejected.storageReady = true;
        rejected.observe("storage");
        rejected.runner.report(rejected.run, new GeneralSecurityException("Fixture trust rejection"));
        rejected.observe("reject");
        StorageReplay applied = new StorageReplay(root, "already-applied-guard");
        applied.start();
        applied.download();
        applied.verify();
        UpdateJournal applying = applied.store.read().applyIntent("boot", true).applying("boot");
        for (UpdateJournal journal : new UpdateJournal[]{applying, applying.reconcile("source", "boot")}) {
            applied.store.seed(journal);
            applied.runner.active = applied.run;
            applied.runner.report(applied.run, applied.refusal());
            applied.observe("defensiveObserve");
        }
    }
}
