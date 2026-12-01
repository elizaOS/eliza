// spec/os/android/notificationProjection.md, "Story: Show the agent's notices once"; spec/os/android/notificationProjection.md, "A notice the agent marks read or removes leaves the shade"; spec/core/notifications/index.md, "A native record keeps a deep link only when the device can open it"
package ai.eliza.plugins.notifications;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONObject;

public final class AgentNoticeProjectionTest {
  private static final String EPOCH = "0b7c3a52-7e1f-4c55-9a4e-2f0d8b6c1e93";
  private static final String OWNER = "a".repeat(64);
  private static int checks;

  private static void check(boolean value, String label) {
    checks++;
    if (!value) throw new AssertionError("Check " + checks + ": " + label);
  }

  static final class Agent implements NativeNotificationProjection.Agent {
    final List<JSONObject> rows = new ArrayList<>();
    final List<NativeNotificationProjection.Watcher> watchers = new ArrayList<>();
    int sequence;

    JSONObject notify(String title, String deepLink, String groupKey) throws Exception {
      JSONObject row = new JSONObject().put("id", java.util.UUID.randomUUID().toString()).put("title", title).put("body", "lunch?")
          .put("category", "message").put("priority", "normal").put("createdAt", 1).put("readAt", JSONObject.NULL).put("expiresAt", JSONObject.NULL)
          .put("nativeEpoch", EPOCH).put("nativeSequence", ++sequence).put("deepLink", deepLink).put("groupKey", groupKey);
      rows.removeIf(kept -> kept.optString("groupKey").equals(groupKey));
      rows.add(row);
      return row;
    }

    void publish(String type, JSONObject payload) throws Exception {
      String frame = new JSONObject().put("type", "agent_event").put("stream", "notification").put("runId", "run").put("seq", 1)
          .put("payload", payload.put("type", type)).toString();
      for (NativeNotificationProjection.Watcher watcher : List.copyOf(watchers)) watcher.frame(frame);
    }

    void arrive(JSONObject row) throws Exception { publish("notification", new JSONObject().put("notification", row).put("nativeNotification", row)); }
    void read(JSONObject row) throws Exception {
      row.put("readAt", 2);
      publish("notification_update", new JSONObject().put("notification", row).put("nativeNotification", row));
    }
    void remove(JSONObject row) throws Exception {
      rows.remove(row);
      publish("notification_update", new JSONObject().put("notification", row).put("removed", true));
    }

    @Override public AutoCloseable watch(NativeNotificationProjection.Watcher watcher) {
      watchers.add(watcher);
      return () -> watchers.remove(watcher);
    }

    @Override public NativeNotificationProjection.Answer page(String path) throws Exception {
      java.util.Map<String, String> query = new java.util.HashMap<>();
      for (String pair : path.substring(path.indexOf('?') + 1).split("&")) query.put(pair.split("=")[0], pair.split("=")[1]);
      if (query.containsKey("nativeEpoch") && !EPOCH.equals(query.get("nativeEpoch"))) return new NativeNotificationProjection.Answer(409, "{}");
      long after = Long.parseLong(query.get("afterSequence"));
      long through = query.containsKey("throughSequence") ? Long.parseLong(query.get("throughSequence")) : sequence;
      JSONArray listed = new JSONArray();
      for (JSONObject row : rows) if (row.getLong("nativeSequence") > after && row.getLong("nativeSequence") <= through) listed.put(row);
      JSONObject page = new JSONObject().put("notifications", listed).put("nativeEpoch", EPOCH).put("throughSequence", through)
          .put("nextSequence", through).put("complete", true).put("unreadCount", 0).put("serviceStatus", "ready");
      return new NativeNotificationProjection.Answer(200, page.toString());
    }
  }

  static final class Shade implements NativeNotificationProjection.Shade {
    final List<String> posted = new ArrayList<>();
    final List<String> withdrawn = new ArrayList<>();
    final java.util.Map<String, String> showing = new java.util.LinkedHashMap<>();
    @Override public boolean post(JSONObject notification) {
      posted.add(notification.getString("id") + " " + NativeNotificationRoute.view(notification.optString("deepLink", null)));
      showing.put(notification.optString("groupKey", notification.getString("id")), notification.getString("id"));
      return true;
    }
    @Override public void withdraw(String id) {
      withdrawn.add(id);
      showing.values().remove(id);
    }
    @Override public java.util.Set<String> shown() { return new java.util.HashSet<>(showing.values()); }
  }

  private static void settle(ExecutorService work) throws Exception {
    for (int round = 0; round < 3; round++) work.submit(() -> { }).get();
  }

  public static void main(String[] args) throws Exception {
    Path root = Files.createTempDirectory("agent-notices").toRealPath();
    Agent agent = new Agent();
    Shade shade = new Shade();
    List<Exception> failures = new ArrayList<>();
    ExecutorService work = Executors.newSingleThreadExecutor();
    NativeNotificationProjection projection = new NativeNotificationProjection(root, OWNER, shade, directory -> { }, agent, work, failures::add);

    JSONObject before = agent.notify("Old news", "/slack/conversations/T01ACME/C0GENERAL", "slack:T01ACME:C0GENERAL");
    projection.connect();
    settle(work);
    check(shade.posted.isEmpty() && failures.isEmpty(), "what the inbox held before the device watched is history, never announced");
    check(agent.watchers.size() == 1, "the projection watches the agent's notice stream");

    JSONObject direct = agent.notify("Bob Stone", "/slack/conversations/T01ACME/D0BOB", "slack:T01ACME:D0BOB");
    agent.arrive(direct);
    settle(work);
    check(shade.posted.equals(List.of(direct.getString("id") + " slack/conversations/T01ACME/D0BOB")), "a new Slack direct message is posted with its conversation view");
    check("app://slack/conversations/T01ACME/D0BOB".equals(NativeNotificationRoute.uri("app", direct.getString("deepLink"), direct.getString("id"), null, null)), "its tap opens that conversation");

    JSONObject reply = agent.notify("Bob Stone", "/slack/conversations/T01ACME/D0BOB/1700000000.000100", "slack:T01ACME:D0BOB");
    agent.arrive(reply);
    settle(work);
    check(shade.posted.size() == 2 && shade.posted.get(1).endsWith("slack/conversations/T01ACME/D0BOB/1700000000.000100")
        && reply.getString("groupKey").equals(direct.getString("groupKey")), "the next message posts under the same group, replacing the shown one");

    agent.read(reply);
    settle(work);
    check(shade.withdrawn.equals(List.of(reply.getString("id"))) && shade.posted.size() == 2, "reading the conversation withdraws its notice and posts nothing");

    JSONObject chat = agent.notify("Ana", "/telegram/chats/user:42", "telegram:user:42");
    JSONObject proposal = agent.notify("Telegram message to Ana waits for your review", "/telegram/proposals/3", "telegram:proposal");
    JSONObject draft = agent.notify("Slack message to #general waits for your review", "/slack/drafts/slack-draft-0b7c3a52-7e1f-4c55-9a4e-2f0d8b6c1e93", "slack:T01ACME:drafts");
    JSONObject foreign = agent.notify("Elsewhere", "/slack/conversations/T01ACME/../settings", "slack:T01ACME:x");
    for (JSONObject row : List.of(chat, proposal, draft, foreign)) agent.arrive(row);
    settle(work);
    check(shade.posted.subList(2, 6).equals(List.of(chat.getString("id") + " telegram/chats/user:42", proposal.getString("id") + " telegram/proposals/3",
        draft.getString("id") + " slack/drafts/slack-draft-0b7c3a52-7e1f-4c55-9a4e-2f0d8b6c1e93", foreign.getString("id") + " null")),
        "Telegram chats, proposals and Slack drafts open their own views; a link outside the vocabulary opens none");

    JSONObject unread = new JSONObject(chat.toString());
    agent.publish("notification_update", new JSONObject().put("notification", unread).put("nativeNotification", unread));
    agent.remove(proposal);
    settle(work);
    check(shade.withdrawn.equals(List.of(reply.getString("id"), proposal.getString("id"))), "a change that leaves a notice unread keeps it; a removed one leaves the shade");

    JSONObject missed = agent.notify("Carol", "/telegram/chats/chat:7", "telegram:chat:7");
    chat.put("readAt", 3);
    projection.connect();
    settle(work);
    check(shade.posted.size() == 7 && shade.posted.get(6).equals(missed.getString("id") + " telegram/chats/chat:7"), "a notice missed while away is posted by the next crawl");
    check(shade.withdrawn.equals(List.of(reply.getString("id"), proposal.getString("id"), chat.getString("id")))
        && shade.shown().equals(java.util.Set.of(draft.getString("id"), foreign.getString("id"), missed.getString("id"))),
        "a notice the agent marked read while the device was away leaves the shade on reconnect, and the unread ones stay");
    agent.arrive(missed);
    settle(work);
    check(shade.posted.size() == 7 && agent.watchers.size() == 1, "its late live frame never posts it twice, and a reconnect keeps one watch");
    check(failures.isEmpty() && before.getLong("nativeSequence") == 1, "nothing failed");

    java.util.concurrent.CountDownLatch busy = new java.util.concurrent.CountDownLatch(1);
    work.execute(() -> { try { busy.await(); } catch (InterruptedException stopped) { Thread.currentThread().interrupt(); } });
    agent.arrive(agent.notify("Dana", "/telegram/chats/user:9", "telegram:user:9"));
    projection.close();
    check(work.isTerminated() && agent.watchers.isEmpty() && shade.posted.size() == 7 && failures.isEmpty(),
        "closing waits for the work, drops what was queued, posts nothing more and stops watching");
    System.out.println("AgentNoticeProjectionTest checks: " + checks);
  }
}
