package ai.eliza.os.agent;

import ai.eliza.os.agent.ChannelPolicy.Topic;
import ai.eliza.plugins.notifications.NativeNotificationProjection;
import ai.eliza.plugins.notifications.NativeNotificationProjector;
import android.app.Activity;
import android.content.Context;
import android.util.Log;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;

public final class AgentNotices {
  private static final String TAG = "AgentNotices";

  private AgentNotices() {}

  public static AutoCloseable mount(Context context, Class<? extends Activity> tapComponent, String owner) throws IOException {
    Context app = context.getApplicationContext();
    NativeNotificationProjection projection = new NativeNotificationProjection(app.getNoBackupFilesDir().toPath().toRealPath(), owner,
      new NativeNotificationProjection.Shade() {
        @Override public boolean post(JSONObject notification) throws Exception { return NativeNotificationProjector.post(app, tapComponent, owner, notification); }
        @Override public void withdraw(String id) throws Exception { NativeNotificationProjector.withdraw(app, owner, id); }
        @Override public Set<String> shown() { return NativeNotificationProjector.shown(app, owner); }
      },
      NativeNotificationProjector::syncDirectory, AGENT, Executors.newSingleThreadExecutor(),
      error -> Log.w(TAG, "Agent notices paused until the agent is ready again", error));
    AutoCloseable ready = AgentService.onReady(projection::connect);
    return () -> { ready.close(); projection.close(); };
  }

  private static final NativeNotificationProjection.Agent AGENT = new NativeNotificationProjection.Agent() {
    @Override public AutoCloseable watch(NativeNotificationProjection.Watcher watcher) {
      return AgentService.subscribe(Topic.NOTICES, new AgentChannel.Listener() {
        @Override public void head(String id, long index, int status, Map<String, String> headers) { }
        @Override public void chunk(String id, long index, byte[] data) { }
        @Override public void event(String id, long index, JSONObject event) { watcher.frame(event.toString()); }
        @Override public void settled(String id, ChannelPolicy.Outcome outcome, byte[] body) { }
      });
    }

    @Override public NativeNotificationProjection.Answer page(String path) throws Exception {
      AgentChannel.Response answer = AgentService.request("GET", path, null).get(30, TimeUnit.SECONDS);
      return new NativeNotificationProjection.Answer(answer.status(), new String(answer.body(), StandardCharsets.UTF_8));
    }
  };
}
