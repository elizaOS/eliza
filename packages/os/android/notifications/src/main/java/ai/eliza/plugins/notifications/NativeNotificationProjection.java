package ai.eliza.plugins.notifications;

import java.io.IOException;
import java.nio.file.Path;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;
import java.util.function.Consumer;
import org.json.JSONObject;

public final class NativeNotificationProjection implements AutoCloseable {
    public interface Watcher { void frame(String frame); }
    public record Answer(int status, String body) {}
    public interface Agent {
        AutoCloseable watch(Watcher watcher) throws Exception;
        Answer page(String path) throws Exception;
    }
    public interface Shade {
        boolean post(JSONObject notification) throws Exception;
        void withdraw(String id) throws Exception;
    }

    private final NativeNotificationInbox inbox;
    private final Shade shade;
    private final Agent agent;
    private final ExecutorService work;
    private final Consumer<Exception> failed;
    private AutoCloseable watching;

    public NativeNotificationProjection(Path root, String owner, Shade shade, NativeNotificationInbox.DirectorySync sync, Agent agent,
            ExecutorService work, Consumer<Exception> failed) throws IOException {
        this.shade = java.util.Objects.requireNonNull(shade);
        this.agent = java.util.Objects.requireNonNull(agent);
        this.work = java.util.Objects.requireNonNull(work);
        this.failed = java.util.Objects.requireNonNull(failed);
        this.inbox = new NativeNotificationInbox(root, owner, shade::post, sync);
    }

    public void connect() {
        later(() -> {
            stopWatching();
            inbox.beginBaseline();
            watching = agent.watch(frame -> later(() -> live(frame)));
            crawl();
        });
    }

    private void live(String frame) throws Exception {
        JSONObject notification = NativeNotificationWire.notification(frame);
        if (notification != null) {
            if ("buffered".equals(inbox.acceptLive(notification).getString("state"))) crawl();
            return;
        }
        String withdrawn = NativeNotificationWire.withdrawal(frame);
        if (withdrawn != null) shade.withdraw(withdrawn);
    }

    private void crawl() throws Exception {
        while (true) {
            JSONObject cursor = inbox.pageCursor();
            Answer answer = agent.page(NativeNotificationWire.pagePath(cursor));
            if (answer.status() == 409) { inbox.restartEpoch(); continue; }
            if (answer.status() != 200) throw new IOException("Notification page answered " + answer.status());
            if (inbox.acceptPage(new JSONObject(answer.body()), cursor)) return;
        }
    }

    private interface Step { void run() throws Exception; }

    private void later(Step step) {
        try { work.execute(() -> attempt(step)); } catch (RejectedExecutionException closed) { failed.accept(closed); }
    }

    private void attempt(Step step) {
        try { step.run(); } catch (Exception error) { failed.accept(error); }
    }

    private void stopWatching() throws Exception {
        AutoCloseable current = watching;
        watching = null;
        if (current != null) current.close();
    }

    @Override public void close() {
        later(this::stopWatching);
        work.shutdown();
    }
}
