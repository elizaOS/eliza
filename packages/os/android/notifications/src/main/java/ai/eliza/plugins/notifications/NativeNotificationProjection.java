package ai.eliza.plugins.notifications;

import java.io.IOException;
import java.nio.file.Path;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicBoolean;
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
        Set<String> shown() throws Exception;
        void retire() throws Exception;
    }

    private final NativeNotificationInbox inbox;
    private final Shade shade;
    private final Agent agent;
    private final ExecutorService work;
    private final Executor retirement;
    private final Consumer<Exception> failed;
    private final AtomicBoolean closed = new AtomicBoolean();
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
        this.inbox = new NativeNotificationInbox(root, owner, this::post, sync, this::requireCurrent);
    }

    public void connect() {
        later(() -> {
            stopWatching();
            inbox.beginBaseline();
            requireCurrent();
            watching = agent.watch(frame -> later(() -> live(frame)));
            crawl();
            reconcile();
        });
    }

    private boolean post(JSONObject notice) throws Exception {
        synchronized (presentation) {
            requireCurrent();
            return shade.post(notice);
        }
    }

    private void withdraw(String id) throws Exception {
        synchronized (presentation) {
            requireCurrent();
            shade.withdraw(id);
        }
    }

    private void live(String frame) throws Exception {
        JSONObject notification = NativeNotificationWire.notification(frame);
        if (notification != null) {
            if ("buffered".equals(inbox.acceptLive(notification).getString("state"))) crawl();
            return;
        }
        String withdrawn = NativeNotificationWire.withdrawal(frame);
        if (withdrawn != null) withdraw(withdrawn);
    }

    private JSONObject page(JSONObject cursor) throws Exception {
        requireCurrent();
        Answer answer = agent.page(NativeNotificationWire.pagePath(cursor));
        requireCurrent();
        if (answer.status() == 409) return null;
        if (answer.status() != 200) throw new IOException("Notification page answered " + answer.status());
        return new JSONObject(answer.body());
    }

    private void crawl() throws Exception {
        while (true) {
            JSONObject cursor = inbox.pageCursor();
            JSONObject page = page(cursor);
            if (page == null) { inbox.restartEpoch(); continue; }
            if (inbox.acceptPage(page, cursor)) return;
        }
    }

    private void reconcile() throws Exception {
        requireCurrent();
        Set<String> shown = shade.shown();
        if (shown.isEmpty()) return;
        Set<String> unread = new HashSet<>();
        JSONObject cursor = new JSONObject().put("afterSequence", 0);
        while (true) {
            JSONObject answered = page(cursor);
            if (answered == null) throw new IOException("Notification inbox changed while the shade was compared");
            JSONObject listed = NativeNotificationWire.page(answered, cursor);
            JSONArray rows = listed.getJSONArray("notifications");
            for (int i = 0; i < rows.length(); i++) if (rows.getJSONObject(i).isNull("readAt")) unread.add(rows.getJSONObject(i).getString("id"));
            if (listed.getBoolean("complete")) break;
            cursor = new JSONObject().put("afterSequence", listed.getLong("nextSequence")).put("nativeEpoch", listed.getString("nativeEpoch"))
                .put("throughSequence", listed.getLong("throughSequence"));
        }
        for (String id : shown) if (!unread.contains(id)) withdraw(id);
    }

    private interface Step { void run() throws Exception; }

    private void requireCurrent() {
        if (closed.get()) throw new CancellationException("Notification projection retired");
    }

    private void later(Step step) {
        if (closed.get()) return;
        try { work.execute(() -> attempt(step)); } catch (RejectedExecutionException stopped) { if (!closed.get()) failed.accept(stopped); }
    }

    private void attempt(Step step) {
        if (closed.get()) return;
        try { step.run(); } catch (Exception error) { if (!closed.get()) failed.accept(error); }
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
