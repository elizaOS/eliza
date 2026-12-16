// spec/os/android/notificationProjection.md, "Story: Show the agent's notices once"; spec/os/android/notificationProjection.md, "A notice the agent marks read or removes leaves the shade"; spec/core/notifications/index.md, "A native record keeps a deep link only when the device can open it"
package ai.eliza.plugins.notifications;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONObject;

public final class AgentNoticeProjectionTest {
  private static final String EPOCH = "0b7c3a52-7e1f-4c55-9a4e-2f0d8b6c1e93";
  private static final String NEXT_EPOCH = "00000000-0000-4000-8000-000000000099";
  private static final String OWNER = "a".repeat(64);
  private static int checks;

  private static void check(boolean value, String label) {
    checks++;
    if (!value) throw new AssertionError("Check " + checks + ": " + label);
  }

  private static final class Held {
    final CountDownLatch entered = new CountDownLatch(1), release = new CountDownLatch(1);
    void untilReleased() throws Exception { entered.countDown(); await(release); }
    void awaitEntry() throws Exception { await(entered); }
    private static void await(CountDownLatch latch) throws Exception {
      if (!latch.await(5, TimeUnit.SECONDS)) throw new AssertionError("Notice fixture did not reach its next step");
    }
  }

  static final class Agent implements NativeNotificationProjection.Agent {
    final List<JSONObject> rows = new ArrayList<>();
    final List<NativeNotificationProjection.Watcher> watchers = new ArrayList<>();
    int sequence;
    String epoch = EPOCH;
    int pageSize = 128;
    boolean failContinuation;
    Held nextPage, nextContinuation;

    JSONObject notify(String title, String deepLink, String groupKey) throws Exception {
      JSONObject row = new JSONObject().put("id", UUID.randomUUID().toString()).put("title", title).put("body", "lunch?")
          .put("category", "message").put("priority", "normal").put("createdAt", 1).put("readAt", JSONObject.NULL).put("expiresAt", JSONObject.NULL)
          .put("nativeEpoch", epoch).put("nativeSequence", ++sequence).put("deepLink", deepLink).put("groupKey", groupKey);
      rows.removeIf(kept -> kept.optString("groupKey").equals(groupKey));
      rows.add(row);
      return row;
    }

    String frame(String type, JSONObject payload) throws Exception {
      return new JSONObject().put("type", "agent_event").put("stream", "notification").put("runId", "run").put("seq", 1)
          .put("payload", payload.put("type", type)).toString();
    }

    void publish(String type, JSONObject payload) throws Exception {
      String frame = frame(type, payload);
      for (NativeNotificationProjection.Watcher watcher : List.copyOf(watchers)) watcher.frame(frame);
    }

    void arrive(JSONObject row) throws Exception { publish("notification", new JSONObject().put("notification", row).put("nativeNotification", row)); }
    void read(JSONObject row) throws Exception {
      row.put("readAt", 2);
      publish("notification_update", new JSONObject().put("notification", row).put("nativeNotification", row));
    }
    void remove(JSONObject row) throws Exception {
      rows.remove(row);
      JSONObject withoutCoordinates = new JSONObject(row.toString());
      withoutCoordinates.remove("nativeEpoch");
      withoutCoordinates.remove("nativeSequence");
      publish("notification_update", new JSONObject().put("notification", withoutCoordinates).put("removed", true));
    }

    @Override public AutoCloseable watch(NativeNotificationProjection.Watcher watcher) {
      watchers.add(watcher);
      return () -> watchers.remove(watcher);
    }

    @Override public NativeNotificationProjection.Answer page(String path) throws Exception {
      Map<String, String> query = new HashMap<>();
      for (String pair : path.substring(path.indexOf('?') + 1).split("&")) query.put(pair.split("=")[0], pair.split("=")[1]);
      boolean continuation = query.containsKey("throughSequence");
      Held held = nextPage;
      if (held != null) { nextPage = null; held.untilReleased(); }
      if (continuation && nextContinuation != null) {
        held = nextContinuation;
        nextContinuation = null;
        held.untilReleased();
      }
      if (query.containsKey("nativeEpoch") && !epoch.equals(query.get("nativeEpoch"))) return new NativeNotificationProjection.Answer(409, "{}");
      if (continuation && failContinuation) {
        failContinuation = false;
        return new NativeNotificationProjection.Answer(503, "{}");
      }
      long after = Long.parseLong(query.get("afterSequence"));
      long through = continuation ? Long.parseLong(query.get("throughSequence")) : sequence;
      JSONArray listed = new JSONArray();
      boolean complete = true;
      long last = after;
      for (JSONObject row : rows) {
        long index = row.getLong("nativeSequence");
        if (index <= after || index > through) continue;
        if (listed.length() == pageSize) {
          complete = false;
          break;
        }
        listed.put(row);
        last = index;
      }
      JSONObject page = new JSONObject().put("notifications", listed).put("nativeEpoch", epoch).put("throughSequence", through)
          .put("nextSequence", complete ? through : last).put("complete", complete).put("unreadCount", 0).put("serviceStatus", "ready");
      return new NativeNotificationProjection.Answer(200, page.toString());
    }
  }

  private record Presentation(String group, String token) {}

  static final class Shade implements NativeNotificationProjection.Shade {
    final List<String> posted = new ArrayList<>();
    final List<String> withdrawn = new ArrayList<>();
    final Map<String, Presentation> receipts;
    Held nextPost;
    int retirements;

    Shade() { this(OWNER, new HashMap<>()); }

    Shade(String owner, Map<String, Map<String, Presentation>> accounts) {
      receipts = accounts.computeIfAbsent(owner, unused -> new HashMap<>());
    }

    @Override public boolean post(JSONObject notification) throws Exception {
      Held held = nextPost;
      if (held != null) { nextPost = null; held.untilReleased(); }
      String id = notification.getString("id");
      String group = notification.optString("groupKey", id);
      receipts.entrySet().removeIf(entry -> entry.getValue().group().equals(group));
      receipts.put(id, new Presentation(group, UUID.randomUUID().toString()));
      posted.add(id + " " + NativeNotificationRoute.view(notification.optString("deepLink", null)));
      return true;
    }

    @Override public void withdraw(String id) {
      withdrawn.add(id);
      receipts.remove(id);
    }

    public Set<String> shown() { return Set.copyOf(receipts.keySet()); }

    public Map<String, String> postedReceipts() {
      Map<String, String> tokens = new HashMap<>();
      for (var receipt : receipts.entrySet()) tokens.put(receipt.getKey(), receipt.getValue().token());
      return Map.copyOf(tokens);
    }

    public void withdrawIfCurrent(String id, String token) {
      Presentation current = receipts.get(id);
      if (current != null && current.token().equals(token)) withdraw(id);
    }

    @Override public void retire() { retirements++; receipts.clear(); }
  }

  private static void settle(ExecutorService work) throws Exception {
    for (int round = 0; round < 3; round++) work.submit(() -> { }).get();
  }

  private enum BlockedWork { Page, Post }

  private static void retirementRace(ExecutorService retirements, BlockedWork pending) throws Exception {
    Path root = Files.createTempDirectory("agent-notices-retirement").toRealPath();
    Agent agent = new Agent();
    Shade shade = new Shade();
    List<Exception> failures = new ArrayList<>();
    ExecutorService work = Executors.newSingleThreadExecutor();
    NativeNotificationProjection projection = new NativeNotificationProjection(root, OWNER, shade, directory -> { }, agent, work, retirements, failures::add);
    Held held = new Held();
    try {
      agent.notify("Baseline", "/chat", "old");
      projection.connect();
      settle(work);
      JSONObject visible = agent.notify("Current notice", "/chat", "visible");
      agent.arrive(visible);
      settle(work);
      JSONObject arrival = agent.notify("Owner notice", "/telegram/chats/user:42", "owner");
      if (pending == BlockedWork.Page) {
        agent.nextPage = held;
        projection.connect();
      } else {
        shade.nextPost = held;
        agent.arrive(arrival);
      }
      held.awaitEntry();
      agent.arrive(agent.notify("Queued notice", "/chat", "queued"));
      var retired = projection.retire().toCompletableFuture();
      var repeated = projection.retire().toCompletableFuture();
      if (pending == BlockedWork.Page) {
        retired.get(5, TimeUnit.SECONDS);
        check(shade.shown().isEmpty() && !work.isTerminated(), "retirement clears the existing shade while the old page remains blocked");
      } else {
        check(!retired.isDone() && !repeated.isDone(), "retirement waits off the caller thread for a local post already in progress");
      }
      held.release.countDown();
      repeated.get(5, TimeUnit.SECONDS);
      check(work.awaitTermination(5, TimeUnit.SECONDS) && agent.watchers.isEmpty() && failures.isEmpty(), "retirement stops watching after blocked work returns");
      check(shade.shown().isEmpty() && shade.retirements == 1 && shade.posted.size() == (pending == BlockedWork.Page ? 1 : 2),
          "neither the stale response nor queued arrivals can reappear after retirement");
    } finally {
      held.release.countDown();
      projection.retire();
      work.shutdownNow();
    }
  }

  private static void reconnectEvidence(ExecutorService retirements) throws Exception {
    Path root = Files.createTempDirectory("agent-notices-reconnect").toRealPath();
    Agent agent = new Agent();
    Map<String, Map<String, Presentation>> accounts = new HashMap<>();
    Shade shade = new Shade(OWNER, accounts);
    Shade otherOwner = new Shade("b".repeat(64), accounts);
    List<Exception> failures = new ArrayList<>();
    ExecutorService work = Executors.newSingleThreadExecutor();
    NativeNotificationProjection projection = new NativeNotificationProjection(root, OWNER, shade, directory -> { }, agent, work, retirements, failures::add);

    try {
      projection.connect();
      settle(work);
      JSONObject read = agent.notify("Read away", "/telegram/chats/user:42", "telegram:read");
      JSONObject removed = agent.notify("Removed away", "/telegram/chats/user:43", "telegram:removed");
      JSONObject replaced = agent.notify("Older group notice", "/telegram/chats/user:44", "telegram:group");
      JSONObject retokened = agent.notify("Receipt will change", "/telegram/chats/user:45", "telegram:retokened");
      for (JSONObject row : List.of(read, removed, replaced, retokened)) agent.arrive(row);
      settle(work);
      otherOwner.post(read);
      Map<String, String> existing = shade.postedReceipts();
      Map<String, String> otherReceipts = otherOwner.postedReceipts();
      check(existing.size() == 4 && otherReceipts.size() == 1, "the two owners have independent exact posted receipts");

      agent.watchers.clear();
      agent.read(read);
      agent.remove(removed);
      agent.read(retokened);
      agent.pageSize = 1;
      agent.failContinuation = true;
      projection.connect();
      settle(work);
      check(failures.size() == 1 && failures.getFirst().getMessage().endsWith("503")
          && shade.withdrawn.isEmpty() && shade.postedReceipts().equals(existing),
          "a failed continuation never retires a receipt even after seeing a read notice");
      failures.clear();

      JSONObject successor;
      Held held = new Held();
      agent.nextContinuation = held;
      projection.connect();
      try {
        held.awaitEntry();
        check(shade.withdrawn.isEmpty(), "the first page cannot retire a notice while the same-epoch continuation is held");
        shade.post(new JSONObject(retokened.toString()).put("readAt", JSONObject.NULL));
        successor = agent.notify("Newer group notice", "/telegram/chats/user:44", "telegram:group");
        agent.arrive(successor);
      } finally {
        held.release.countDown();
      }
      settle(work);
      Set<String> ended = Set.of(read.getString("id"), removed.getString("id"), replaced.getString("id"));
      check(new HashSet<>(shade.withdrawn).containsAll(ended), "a complete scan retires the missed read, removal and previous group notice");
      String currentToken = shade.postedReceipts().get(retokened.getString("id"));
      check(currentToken != null && !currentToken.equals(existing.get(retokened.getString("id")))
          && shade.postedReceipts().containsKey(successor.getString("id"))
          && shade.posted.stream().filter(post -> post.startsWith(successor.getString("id") + " ")).count() == 1
          && shade.withdrawn.size() == ended.size() && otherOwner.postedReceipts().equals(otherReceipts),
          "reconciliation preserves a newer token, the new group notice and the other owner");

    } finally {
      projection.retire().toCompletableFuture().get(5, TimeUnit.SECONDS);
      work.awaitTermination(5, TimeUnit.SECONDS);
    }
  }

  private static void epochEvidence(ExecutorService retirements) throws Exception {
    Path root = Files.createTempDirectory("agent-notices-epoch").toRealPath();
    Agent agent = new Agent();
    Shade shade = new Shade();
    List<Exception> failures = new ArrayList<>();
    ExecutorService work = Executors.newSingleThreadExecutor();
    NativeNotificationProjection projection = new NativeNotificationProjection(root, OWNER, shade, directory -> { }, agent, work, retirements, failures::add);
    try {
      projection.connect();
      settle(work);
      JSONObject item = agent.notify("Notice from the prior epoch", "/telegram/chats/user:42", "telegram:previous");
      agent.arrive(item);
      settle(work);
      Map<String, String> original = shade.postedReceipts();
      agent.rows.clear();
      agent.sequence = 0;
      agent.epoch = NEXT_EPOCH;
      projection.connect();
      settle(work);
      check(original.size() == 1 && shade.withdrawn.isEmpty() && shade.postedReceipts().equals(original) && failures.isEmpty(),
          "catch-up crossing into a replacement epoch cannot authorize a withdrawal");
    } finally { projection.retire().toCompletableFuture().get(5, TimeUnit.SECONDS); }
  }

  public static void main(String[] args) throws Exception {
    Path root = Files.createTempDirectory("agent-notices").toRealPath();
    Agent agent = new Agent();
    Shade shade = new Shade();
    List<Exception> failures = new ArrayList<>();
    ExecutorService work = Executors.newSingleThreadExecutor();
    ExecutorService retirements = Executors.newSingleThreadExecutor();
    NativeNotificationProjection projection = new NativeNotificationProjection(root, OWNER, shade, directory -> { }, agent, work, retirements, failures::add);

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

    NativeNotificationProjection.Watcher superseded = agent.watchers.getFirst();
    projection.connect();
    settle(work);
    JSONObject readDraft = new JSONObject(draft.toString()).put("readAt", 2);
    JSONObject foreignEpoch = new JSONObject(readDraft.toString()).put("nativeEpoch", NEXT_EPOCH);
    agent.publish("notification_update", new JSONObject().put("nativeNotification", foreignEpoch));
    superseded.frame(agent.frame("notification_update", new JSONObject().put("nativeNotification", readDraft)));
    settle(work);
    check(shade.withdrawn.size() == 3 && shade.shown().contains(draft.getString("id")) && failures.isEmpty(),
        "a notice from another epoch or a retired watcher cannot withdraw the current presentation");

    for (String link : List.of(
        "/signal/chats/aci%3Aalice", "/signal/chats/group%3Aab_C-2", "/signal/chats/note%3Aself",
        "/signal/chats/%2B15551234567", "/signal/proposals/7", "/signal/proposals/9007199254740991")) {
      check(("app:/" + link).equals(NativeNotificationRoute.uri("app", link, direct.getString("id"), EPOCH, NEXT_EPOCH)),
          "a Signal tap forwards one exact path without the agent chat's identifiers");
    }
    for (String invalid : List.of(
        "/signal/chats/aci:alice", "/signal/chats/aci%3aalice", "/signal/chats/aci%253Aalice",
        "/signal/chats/aci%3A%61lice", "/signal/chats/aci%3Aalice%2Fsend", "/signal/chats/aci%3Aalice/approve",
        "/signal/chats/aci%3Aalice?send=yes", "/signal/chats/aci%3Aalice#message", "/signal/chats/aci%3Aalice%",
        "/signal/chats/group%3A", "/signal/chats/note%3Aother", "/signal/chats/%2B01234567",
        "/signal/chats/+15551234567", "/signal/chats/%2b15551234567", "/signal/chats/%2B123456",
        "/signal/chats/aci%3Aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "/signal/chats/%2B1234567890123456", "/signal/chat/aci%3Aalice", "https://signal/chats/aci%3Aalice",
        "/signal/proposals/0", "/signal/proposals/01", "/signal/proposals/-1", "/signal/proposals/1.5",
        "/signal/proposals/9007199254740992", "/signal/proposals/7?approve=true", "/signal/proposals/7#review",
        "/signal/proposals/7/approve")) {
      check(NativeNotificationRoute.uri("app", invalid, direct.getString("id"), null, null) == null,
          "a malformed Signal link opens no view");
    }
    JSONObject signal = agent.notify("Signal", "/signal/chats/aci%3Aalice", "signal:aci:alice");
    JSONObject review = agent.notify("Review", "/signal/proposals/7", "signal:proposal");
    JSONObject wrongChat = agent.notify("Mixed", "/signal/chats/aci%3Aalice", "signal:aci:bob");
    JSONObject wrongGroup = agent.notify("Mixed", "/signal/proposals/7", "signal:aci:carol");
    JSONObject wrongView = agent.notify("Mixed", "/chat", "signal:aci:dave");
    JSONObject wrongCategory = agent.notify("Mixed", "/signal/chats/group%3Ateam", "signal:group:team").put("category", "workflow");
    for (JSONObject notice : List.of(signal, review, wrongChat, wrongGroup, wrongView, wrongCategory)) agent.arrive(notice);
    JSONObject directChat = agent.notify("Signal", "/signal/chats/%2B15551234567", "signal:+15551234567").put("source", "signal");
    JSONObject other = agent.notify("Mixed", "/signal/chats/group%3Aother", "signal:group:other").put("source", "slack");
    JSONObject unknown = agent.notify("Unknown", "/signal/chats/aci%3Aunknown", "signal:aci:unknown");
    for (JSONObject rawNotice : List.of(directChat, other, unknown)) agent.publish("notification", new JSONObject().put("notification", rawNotice));
    settle(work);
    check(shade.posted.subList(7, 16).equals(List.of(signal.getString("id") + " signal/chats/aci%3Aalice",
        review.getString("id") + " signal/proposals/7", wrongChat.getString("id") + " null",
        wrongGroup.getString("id") + " null", wrongView.getString("id") + " null", wrongCategory.getString("id") + " null",
        directChat.getString("id") + " signal/chats/%2B15551234567", other.getString("id") + " null",
        unknown.getString("id") + " null")),
        "the host sees a Signal destination only for a message with its exact chat or proposal group");
    agent.read(signal);
    agent.remove(review);
    settle(work);
    check(!shade.shown().contains(signal.getString("id")) && !shade.shown().contains(review.getString("id")),
        "reading the chat and removing the proposal retire their own notices");

    CountDownLatch busy = new CountDownLatch(1);
    work.execute(() -> { try { busy.await(); } catch (InterruptedException stopped) { Thread.currentThread().interrupt(); } });
    agent.arrive(agent.notify("Dana", "/telegram/chats/user:9", "telegram:user:9"));
    try {
      projection.retire().toCompletableFuture().get(5, TimeUnit.SECONDS);
    } finally { busy.countDown(); }
    check(work.awaitTermination(5, TimeUnit.SECONDS) && agent.watchers.isEmpty() && shade.posted.size() == 16 && failures.isEmpty()
        && shade.shown().isEmpty(), "retirement drops queued work, clears the shade and stops the watch");
    try {
      retirementRace(retirements, BlockedWork.Page);
      retirementRace(retirements, BlockedWork.Post);
      reconnectEvidence(retirements);
      epochEvidence(retirements);
    } finally { retirements.shutdownNow(); }
    System.out.println("AgentNoticeProjectionTest checks: " + checks);
  }
}
