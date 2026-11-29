// spec/os/android/taskKeys.md, "Story: Keep each account's tasks under its own key"; spec/os/android/taskKeys.md, "Each account has at most one task key, and a stored key is never replaced"; spec/os/android/taskKeys.md, "The current account's key is released only as the storage key of a launch newer than every earlier one"; spec/os/android/taskKeys.md, "An account change, a sign-out or a reset retires the release"
package ai.eliza.plugins.securestore.nativeonly;

import java.io.BufferedReader;
import java.io.File;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONObject;

public final class TaskKeyCustodyReplay {
  private static final String AUTHORITY = "https://eliza.example";

  private static final class Entry {
    final String userId;
    final String organizationId;
    final String uuid;
    final int keyNum;
    final byte[] bytes;

    Entry(String userId, String organizationId, String uuid, int keyNum) {
      this.userId = userId;
      this.organizationId = organizationId;
      this.uuid = uuid;
      this.keyNum = keyNum;
      this.bytes = new byte[32];
      this.bytes[0] = (byte) (keyNum & 0xff);
      this.bytes[1] = (byte) ((keyNum >> 8) & 0xff);
    }
  }

  private final File recordsDir;
  private final Map<String, Entry> byOwner = new LinkedHashMap<>();
  private final List<Entry> ordered = new ArrayList<>();
  private TaskKeyCustody custody;
  private TaskKeyCustody.Account verified;
  private TaskKeyCustody.StorageKey currentRelease;
  private String releaseOwner;
  private long lastEpoch;
  private int lastKey;
  private String pendingObservation = "Absent";
  private String pendingUserId = "";
  private String pendingOrgId = "";

  private TaskKeyCustodyReplay() throws Exception {
    recordsDir = Files.createTempDirectory("eliza-task-keys-replay-").toFile();
    recordsDir.deleteOnExit();
    reset();
  }

  private void reset() {
    if (custody != null) custody.reset();
    byOwner.clear();
    ordered.clear();
    verified = null;
    currentRelease = null;
    releaseOwner = null;
    lastEpoch = 0;
    lastKey = 0;
    TaskKeyCustody.KeySlots slots = new TaskKeyCustody.KeySlots() {
      @Override public boolean isPerSlot() { return true; }

      @Override public TaskDataKeyStore.Key read(String owner, String store) throws Exception {
        if ("Unreadable".equals(pendingObservation)) {
          throw new IllegalStateException("slot unreadable");
        }
        if ("Absent".equals(pendingObservation)) {
          return null;
        }
        Entry existing = byOwner.get(owner);
        if (existing == null) {
          existing = registerEntry(owner);
        }
        return new TaskDataKeyStore.Key(existing.uuid, existing.bytes.clone());
      }

      @Override public TaskDataKeyStore.Key createIfAbsent(String owner, String store) throws Exception {
        Entry entry = registerEntry(owner);
        return new TaskDataKeyStore.Key(entry.uuid, entry.bytes.clone());
      }
    };
    custody = new TaskKeyCustody(recordsDir, slots, AUTHORITY);
  }

  private Entry registerEntry(String owner) {
    Entry existing = byOwner.get(owner);
    if (existing != null) return existing;
    lastKey += 1;
    Entry created = new Entry(pendingUserId, pendingOrgId, UUID.randomUUID().toString(), lastKey);
    byOwner.put(owner, created);
    ordered.add(created);
    return created;
  }

  private JSONObject stateJson() {
    JSONObject state = new JSONObject();
    JSONObject ver = new JSONObject();
    ver.put("userId", verified == null ? "" : verified.userId);
    ver.put("organizationId", verified == null ? "" : verified.organizationId);
    state.put("verified", ver);
    JSONArray keysArr = new JSONArray();
    for (Entry entry : ordered) {
      JSONObject acc = new JSONObject().put("userId", entry.userId).put("organizationId", entry.organizationId);
      keysArr.put(new JSONObject().put("account", acc).put("key", entry.keyNum));
    }
    state.put("keys", keysArr);
    state.put("lastKey", lastKey);
    state.put("lastEpoch", lastEpoch);
    if (currentRelease != null && !currentRelease.retired() && releaseOwner != null && byOwner.containsKey(releaseOwner)) {
      Entry entry = byOwner.get(releaseOwner);
      JSONObject rel = new JSONObject();
      rel.put("tag", "Released");
      rel.put("account", new JSONObject().put("userId", entry.userId).put("organizationId", entry.organizationId));
      rel.put("epoch", currentRelease.epoch);
      rel.put("key", entry.keyNum);
      state.put("release", rel);
    } else {
      state.put("release", new JSONObject().put("tag", "NoRelease"));
    }
    return state;
  }

  private JSONObject step(JSONObject event) throws Exception {
    String type = event.getString("type");
    JSONArray out = new JSONArray();
    boolean accepted;
    switch (type) {
      case "accountVerified" -> {
        JSONObject acc = event.getJSONObject("account");
        String userId = acc.getString("userId");
        String orgId = acc.getString("organizationId");
        if (userId.isEmpty() || orgId.isEmpty()) {
          accepted = false;
        } else {
          TaskKeyCustody.Account next = new TaskKeyCustody.Account(userId, orgId);
          custody.accountVerified(next);
          if (!next.equals(verified)) {
            verified = next;
            currentRelease = null;
            releaseOwner = null;
          }
          accepted = true;
        }
      }
      case "signedOut" -> {
        if (verified == null) {
          accepted = false;
        } else {
          custody.signedOut();
          verified = null;
          currentRelease = null;
          releaseOwner = null;
          accepted = true;
        }
      }
      case "reset" -> {
        custody.reset();
        byOwner.clear();
        ordered.clear();
        verified = null;
        currentRelease = null;
        releaseOwner = null;
        lastEpoch = 0;
        lastKey = 0;
        accepted = true;
      }
      case "release" -> {
        JSONObject acc = event.getJSONObject("account");
        String userId = acc.getString("userId");
        String orgId = acc.getString("organizationId");
        long epoch = event.getLong("epoch");
        JSONObject obs = event.getJSONObject("observed");
        if (userId.isEmpty() || orgId.isEmpty()) {
          accepted = false;
        } else {
          TaskKeyCustody.Account reqAcc = new TaskKeyCustody.Account(userId, orgId);
          pendingObservation = obs.getString("tag");
          pendingUserId = userId;
          pendingOrgId = orgId;
          try {
            TaskKeyCustody.StorageKey key = custody.releaseForLaunch(reqAcc, epoch);
            lastEpoch = epoch;
            currentRelease = key;
            releaseOwner = custody.ownerIdentity(reqAcc);
            Entry entry = byOwner.get(releaseOwner);
            out.put(new JSONObject().put("tag", "StorageKeyReleased").put("epoch", epoch).put("key", entry.keyNum));
            accepted = true;
          } catch (TaskKeyCustody.ReleaseRefused refused) {
            if (refused.refusal == TaskKeyCustody.Refusal.KeyUnavailable) {
              lastEpoch = epoch;
              currentRelease = null;
              releaseOwner = null;
              out.put(new JSONObject().put("tag", "StorageKeyUnavailable"));
              accepted = true;
            } else {
              accepted = false;
            }
          }
        }
      }
      default -> throw new IllegalArgumentException("unknown event " + type);
    }
    return new JSONObject()
        .put("outcome", accepted ? "accepted" : "refused")
        .put("state", stateJson())
        .put("out", out);
  }

  private String answer(String line) throws Exception {
    JSONObject request = new JSONObject(line);
    if (!request.has("event")) {
      reset();
      return new JSONObject().put("state", stateJson()).put("out", new JSONArray()).toString();
    }
    return step(request.getJSONObject("event")).toString();
  }

  public static void main(String[] args) throws Exception {
    TaskKeyCustodyReplay replay = new TaskKeyCustodyReplay();
    BufferedReader input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    PrintStream output = new PrintStream(System.out, true, StandardCharsets.UTF_8);
    for (String line; (line = input.readLine()) != null;) {
      if (line.isBlank()) continue;
      try { output.println(replay.answer(line)); }
      catch (Exception failure) { output.println("{\"error\":" + JSONObject.quote(String.valueOf(failure)) + "}"); }
    }
  }
}
