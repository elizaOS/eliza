// spec/os/android/notificationProjection.md, "Story: Show the agent's notices once"
package ai.eliza.plugins.notifications;

import java.io.IOException;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Consumer;
import org.json.JSONArray;
import org.json.JSONObject;

public final class NativeNotificationProjection {
    public interface Watcher { void frame(String frame); }
    public record Answer(int status, String body) {}
    public interface Agent {
        AutoCloseable watch(Watcher watcher) throws Exception;
        Answer page(String path) throws Exception;
    }
    public interface Shade {
        boolean post(JSONObject notification) throws Exception;
        void withdraw(String id) throws Exception;
        Map<String, String> postedReceipts() throws Exception;
        void withdrawIfCurrent(String id, String token) throws Exception;
        void retire() throws Exception;
    }

    private final NativeNotificationInbox inbox;
    private final Shade shade;
    private final Agent agent;
    private final ExecutorService work;
    private final Executor retirement;
    private final Consumer<Exception> failed;
    private final AtomicBoolean closed = new AtomicBoolean();
    private final AtomicLong generation = new AtomicLong();
    private final Object presentation = new Object();
    private final CompletableFuture<Void> retired = new CompletableFuture<>();
    private AutoCloseable watching;

    public NativeNotificationProjection(Path root, String owner, Shade shade, NativeNotificationInbox.DirectorySync sync, Agent agent,
            ExecutorService work, Executor retirement, Consumer<Exception> failed) throws IOException {
        this.shade = java.util.Objects.requireNonNull(shade);
        this.agent = java.util.Objects.requireNonNull(agent);
        this.work = java.util.Objects.requireNonNull(work);
        this.retirement = java.util.Objects.requireNonNull(retirement);
        this.failed = java.util.Objects.requireNonNull(failed);
        this.inbox = new NativeNotificationInbox(root, owner, shade::post, sync, this::requireCurrent);
    }

    public void connect() {
        long connection = generation.incrementAndGet();
        later(() -> {
            requireCurrent(connection);
            stopWatching();
            inbox.beginBaseline();
            requireCurrent(connection);
            watching = agent.watch(frame -> later(() -> live(connection, frame)));
            String epoch = inbox.pageCursor().optString("nativeEpoch", null);
            crawl(connection);
            if (epoch != null && inbox.matchesEpoch(epoch)) reconcile(connection, epoch);
        });
    }

    private boolean post(long connection, JSONObject notice) throws Exception {
        synchronized (presentation) {
            requireCurrent(connection);
            return shade.post(notice);
        }
    }

    private void live(long connection, String frame) throws Exception {
        requireCurrent(connection);
        JSONObject notification = NativeNotificationWire.notification(frame);
        if (notification != null) {
            if ("buffered".equals(inbox.acceptLive(notification, item -> post(connection, item)).getString("state"))) crawl(connection);
            return;
        }
        NativeNotificationWire.Withdrawal withdrawn = NativeNotificationWire.withdrawal(frame);
        if (withdrawn == null || (withdrawn.nativeEpoch() != null
                && !inbox.matchesEpoch(withdrawn.nativeEpoch()))) return;
        synchronized (presentation) {
            requireCurrent(connection);
            shade.withdraw(withdrawn.id());
        }
    }

    private JSONObject page(long connection, JSONObject cursor) throws Exception {
        requireCurrent(connection);
        Answer answer = agent.page(NativeNotificationWire.pagePath(cursor));
        requireCurrent(connection);
        if (answer.status() == 409) return null;
        if (answer.status() != 200) throw new IOException("Notification page answered " + answer.status());
        return new JSONObject(answer.body());
    }

    private void crawl(long connection) throws Exception {
        while (true) {
            JSONObject cursor = inbox.pageCursor();
            JSONObject page = page(connection, cursor);
            if (page == null) { inbox.restartEpoch(); continue; }
            if (inbox.acceptPage(page, cursor, item -> post(connection, item))) return;
        }
    }

    private void reconcile(long connection, String epoch) throws Exception {
        requireCurrent(connection);
        Map<String, String> candidates = new HashMap<>(shade.postedReceipts());
        JSONObject cursor = new JSONObject().put("nativeEpoch", epoch).put("afterSequence", 0);
        while (!candidates.isEmpty()) {
            JSONObject answered = page(connection, cursor);
            if (answered == null) return;
            JSONObject listed = NativeNotificationWire.page(answered, cursor);
            JSONArray rows = listed.getJSONArray("notifications");
            for (int i = 0; i < rows.length(); i++) {
                JSONObject row = rows.getJSONObject(i);
                if (row.isNull("readAt")) candidates.remove(row.getString("id"));
            }
            if (listed.getBoolean("complete")) {
                for (Map.Entry<String, String> receipt : candidates.entrySet()) {
                    synchronized (presentation) {
                        requireCurrent(connection);
                        shade.withdrawIfCurrent(receipt.getKey(), receipt.getValue());
                    }
                }
                return;
            }
            cursor.put("afterSequence", listed.getLong("nextSequence"))
                .put("throughSequence", listed.getLong("throughSequence"));
        }
    }

    private interface Step { void run() throws Exception; }

    private void requireCurrent() {
        if (closed.get()) throw new CancellationException("Notification projection retired");
    }

    private static final class RetiredConnection extends CancellationException {}

    private void requireCurrent(long connection) {
        requireCurrent();
        if (generation.get() != connection) throw new RetiredConnection();
    }

    private void later(Step step) {
        if (closed.get()) return;
        try { work.execute(() -> attempt(step)); } catch (RejectedExecutionException stopped) { if (!closed.get()) failed.accept(stopped); }
    }

    private void attempt(Step step) {
        if (closed.get()) return;
        try { step.run(); } catch (RetiredConnection ignored) { } catch (Exception error) { if (!closed.get()) failed.accept(error); }
    }

    private void stopWatching() throws Exception {
        AutoCloseable current = watching;
        watching = null;
        if (current != null) current.close();
    }

    public CompletionStage<Void> retire() {
        if (closed.compareAndSet(false, true)) {
            try {
                work.execute(() -> { try { stopWatching(); } catch (Exception error) { failed.accept(error); } });
            } catch (RejectedExecutionException error) { failed.accept(error); }
            work.shutdown();
            try {
                retirement.execute(() -> {
                    try {
                        synchronized (presentation) { shade.retire(); }
                        retired.complete(null);
                    } catch (Exception error) { retired.completeExceptionally(error); }
                });
            } catch (RejectedExecutionException error) { retired.completeExceptionally(error); }
        }
        return retired.thenApply(result -> result);
    }
}
