package ai.eliza.plugins.actionjournal.deletion;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Iterator;
import java.util.Objects;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Single-process durable admission for delayed provider deletions (the reviewed Undo window).
 * Each row names its {@code kind} (calendar, message, thread, voicemail or contact; a row written
 * before kinds were recorded is a calendar row). Rows move queued -> (undone | paused |
 * dispatching -> deleted | conflict | unknown) and a dispatching write is never retried: after
 * process death it reads back as {@code unknown}.
 *
 * <p>{@link Store#save} must commit atomically or throw; callers share one journal instance per
 * slot so its monitor serializes Undo against expiry. No Android types: host-tested by javac.
 */
public final class DeferredDeletionJournal {
 public interface Store { String read() throws Exception; void save(String value) throws Exception; }
 /** Returns a refusal reason (the row pauses) or null to admit the provider write. */
 public interface Admission { String refusal(JSONObject owner, JSONObject target) throws Exception; }
 /** Applies the provider write. Returns {@code {status: deleted|conflict|permission-required|unknown}}. */
 public interface Delete { JSONObject apply(JSONObject target) throws Exception; }

 /** Terminal receipts kept after a new stage retires older ones. */
 public static final int RETAINED_TERMINAL = 127;
 /** Rows at which staging refuses once no terminal receipt is left to retire. */
 public static final int MAX_ROWS = 500;
 /** Bytes kept free within a 4 MiB native slot for dispatch and outcome metadata. */
 public static final int MAX_STAGED_BYTES = 3 * 1024 * 1024;
 private static final int MAX_ACKNOWLEDGEMENTS = 1000;
 private static final Set<String> OUTCOMES = new HashSet<>(Arrays.asList("deleted", "conflict", "permission-required", "unknown"));

 private final Store store;

 public DeferredDeletionJournal(Store store) { this.store = store; }

 private JSONObject read() throws Exception {
  String raw = store.read();
  if (raw == null) return new JSONObject().put("version", 1).put("records", new JSONObject());
  JSONObject data = new JSONObject(raw);
  if (data.getInt("version") != 1) throw new IllegalStateException("Deletion journal unavailable");
  data.getJSONObject("records");
  return data;
 }

 private static JSONObject copy(JSONObject value) throws Exception { return new JSONObject(value.toString()); }

 /** The record kind a stored row belongs to. */
 public static String kindOf(JSONObject row) { return row.optString("kind", "calendar"); }

 /** Exact structural JSON equality (key order ignored). */
 public static boolean same(Object a, Object b) throws Exception {
  if (a instanceof JSONObject && b instanceof JSONObject) {
   JSONObject x = (JSONObject) a, y = (JSONObject) b;
   if (x.length() != y.length()) return false;
   for (Iterator<String> i = x.keys(); i.hasNext();) { String key = i.next(); if (!y.has(key) || !same(x.get(key), y.get(key))) return false; }
   return true;
  }
  if (a instanceof JSONArray && b instanceof JSONArray) {
   JSONArray x = (JSONArray) a, y = (JSONArray) b;
   if (x.length() != y.length()) return false;
   for (int i = 0; i < x.length(); i++) if (!same(x.get(i), y.get(i))) return false;
   return true;
  }
  if (a == null || a == JSONObject.NULL) return b == null || b == JSONObject.NULL;
  // Parsed and in-memory JSON may hold the same number as Integer, Long or Double,
  // as ActionJournal.sameJson already allows; a restaged row must not read as changed.
  if (a instanceof Number && b instanceof Number) {
   try { return new java.math.BigDecimal(a.toString()).compareTo(new java.math.BigDecimal(b.toString())) == 0; }
   catch (NumberFormatException notFinite) { return a.toString().equals(b.toString()); }
  }
  return Objects.equals(a, b);
 }

 /** open, expired or clock-changed for a persisted row. */
 public static String window(JSONObject row, String continuity, long elapsed) throws Exception {
  JSONObject d = row.getJSONObject("deadline");
  return DeletionDeadline.window(d.getString("continuity"), d.getLong("createdElapsed"), d.getLong("expiresElapsed"), continuity, elapsed);
 }

 /** Acknowledgements and listed rows from one read of the journal slot. */
 public static final class Snapshot {
  public final Set<String> acknowledgements;
  public final JSONArray rows;
  Snapshot(Set<String> acknowledgements, JSONArray rows) { this.acknowledgements = acknowledgements; this.rows = rows; }
 }

 // Acknowledgement hides the notice only; its unknown receipt and no-replay state remain intact.
 public synchronized Set<String> acknowledgements() throws Exception { return acknowledgements(read()); }

 private static Set<String> acknowledgements(JSONObject data) {
  JSONObject marks = data.optJSONObject("acknowledgements");
  Set<String> keys = new HashSet<>();
  if (marks != null) for (Iterator<String> i = marks.keys(); i.hasNext();) { String key = i.next(); if (marks.optBoolean(key, false)) keys.add(key); }
  return keys;
 }

 /** {@link #acknowledgements} and {@link #list} from a single slot read (the notice poll). */
 public synchronized Snapshot snapshot(String continuity, long elapsed) throws Exception {
  JSONObject data = read();
  return new Snapshot(acknowledgements(data), list(data, continuity, elapsed));
 }

 public synchronized boolean acknowledged(String kind, String id) throws Exception {
  JSONObject marks = read().optJSONObject("acknowledgements");
  return marks != null && marks.optBoolean(kind + ":" + id, false);
 }

 public synchronized void acknowledge(String kind, String id) throws Exception {
  JSONObject data = read(), marks = data.optJSONObject("acknowledgements");
  if (marks == null) { marks = new JSONObject(); data.put("acknowledgements", marks); }
  if (marks.length() >= MAX_ACKNOWLEDGEMENTS && !marks.has(kind + ":" + id)) throw new IllegalStateException("Deletion acknowledgements require review");
  marks.put(kind + ":" + id, true);
  store.save(data.toString());
 }

 /** Stages one exact reviewed target of {@code kind}. Restaging the same id with the same kind, owner and target is idempotent. */
 public synchronized JSONObject stage(String id, String kind, JSONObject owner, JSONObject target, DeletionDeadline deadline) throws Exception {
  if (id == null || !id.matches("[A-Za-z0-9_-]{1,128}")) throw new IllegalArgumentException("Deletion identity required");
  if (kind == null || !kind.matches("[a-z]{1,16}")) throw new IllegalArgumentException("Deletion kind required");
  JSONObject data = read(), records = data.getJSONObject("records"), prior = records.optJSONObject(id);
  if (prior != null) {
   if (!kind.equals(kindOf(prior)) || !same(owner, prior.getJSONObject("owner")) || !same(target, prior.getJSONObject("target"))) throw new IllegalArgumentException("Deletion identity changed");
   return copy(prior);
  }
  // Terminal entries may retire only after a new explicit review reaches stage.
  // Never evict unknown/dispatching/paused/pending intents. Reuse cannot bypass target guards.
  ArrayList<String> terminal = new ArrayList<>();
  for (Iterator<String> i = records.keys(); i.hasNext();) {
   String key = i.next(), phase = records.getJSONObject(key).getString("phase");
   if ("deleted".equals(phase) || "undone".equals(phase) || "conflict".equals(phase)) terminal.add(key);
  }
  // Oldest first by wall-clock expiry, which survives a reboot; elapsed time only breaks ties.
  terminal.sort((a, b) -> {
   JSONObject x = records.optJSONObject(a).optJSONObject("deadline"), y = records.optJSONObject(b).optJSONObject("deadline");
   int order = Long.compare(x.optLong("expiresAt"), y.optLong("expiresAt"));
   return order != 0 ? order : Long.compare(x.optLong("createdElapsed"), y.optLong("createdElapsed"));
  });
  int retired = 0;
  while (retired < terminal.size() && (retired < terminal.size() - RETAINED_TERMINAL || records.length() >= MAX_ROWS)) records.remove(terminal.get(retired++));
  if (records.length() >= MAX_ROWS) throw new IllegalStateException("Too many unresolved deletions. Resolve pending deletions before deleting more.");
  JSONObject row = new JSONObject().put("version", 1).put("id", id).put("kind", kind).put("owner", copy(owner)).put("target", copy(target)).put("phase", "queued")
   .put("deadline", new JSONObject().put("continuity", deadline.continuity).put("createdElapsed", deadline.createdElapsed).put("expiresElapsed", deadline.expiresElapsed).put("expiresAt", deadline.expiresAt));
  records.put(id, row);
  // Count alone is insufficient when a retained event has a large description.
  String encoded = data.toString();
  while (encoded.getBytes(StandardCharsets.UTF_8).length > MAX_STAGED_BYTES && retired < terminal.size()) { records.remove(terminal.get(retired++)); encoded = data.toString(); }
  if (encoded.getBytes(StandardCharsets.UTF_8).length > MAX_STAGED_BYTES) throw new IllegalStateException("Active deletion history requires review");
  store.save(encoded);
  return copy(row);
 }

 /** Every row with its kind; queued rows carry their window and a dispatching row reads as unknown. */
 public synchronized JSONArray list(String continuity, long elapsed) throws Exception { return list(read(), continuity, elapsed); }

 private static JSONArray list(JSONObject data, String continuity, long elapsed) throws Exception {
  JSONObject records = data.getJSONObject("records");
  JSONArray rows = new JSONArray();
  for (Iterator<String> i = records.keys(); i.hasNext();) {
   JSONObject row = copy(records.getJSONObject(i.next()));
   row.put("kind", kindOf(row));
   if ("queued".equals(row.getString("phase"))) row.put("window", window(row, continuity, elapsed));
   else if ("dispatching".equals(row.getString("phase"))) row.put("phase", "unknown");
   rows.put(row);
  }
  return rows;
 }

 public synchronized JSONObject undo(String id, JSONObject owner, String continuity, long elapsed) throws Exception {
  JSONObject data = read(), row = data.getJSONObject("records").getJSONObject(id);
  if (!same(owner, row.getJSONObject("owner"))) throw new SecurityException("Deletion owner changed");
  String phase = row.getString("phase");
  if (!"queued".equals(phase) && !"paused".equals(phase)) return requireUndone(copy(row));
  if (!"paused".equals(phase) && "expired".equals(window(row, continuity, elapsed))) throw new IllegalStateException("Undo window ended");
  row.put("phase", "undone");
  store.save(data.toString());
  return copy(row);
 }

 /** Undo succeeds only when the item was kept. A settled (deleted, conflicting or uncertain)
  * deletion is never reported back as a successful Undo. A repeated Undo stays successful. */
 public static JSONObject requireUndone(JSONObject row) throws Exception {
  if (!"undone".equals(row.optString("phase"))) throw new IllegalStateException("Undo window ended; deletion " + row.optString("phase", "unknown"));
  return row;
 }

 /** Dispatches one expired queued row at most once. A refused admission pauses it for review. */
 public synchronized JSONObject expire(String id, String continuity, long elapsed, Admission admission, Delete deletion) throws Exception {
  JSONObject data = read(), row = data.getJSONObject("records").getJSONObject(id);
  if (!"queued".equals(row.getString("phase")) || !"expired".equals(window(row, continuity, elapsed))) return copy(row);
  String refusal;
  try { refusal = admission.refusal(copy(row.getJSONObject("owner")), copy(row.getJSONObject("target"))); }
  catch (Exception unavailable) { refusal = "owner-unavailable"; }
  if (refusal != null) { row.put("phase", "paused").put("blocked", refusal); store.save(data.toString()); return copy(row); }
  row.remove("blocked");
  row.put("phase", "dispatching");
  store.save(data.toString());
  JSONObject outcome;
  try { outcome = deletion.apply(copy(row.getJSONObject("target"))); }
  catch (Exception unknown) { outcome = null; }
  if (outcome == null) outcome = new JSONObject().put("status", "unknown");
  String status = outcome.optString("status", "unknown");
  if (!OUTCOMES.contains(status)) status = "unknown";
  row.put("phase", "permission-required".equals(status) ? "paused" : status).put("outcome", outcome);
  if ("permission-required".equals(status)) row.put("blocked", status);
  store.save(data.toString());
  return copy(row);
 }
}
