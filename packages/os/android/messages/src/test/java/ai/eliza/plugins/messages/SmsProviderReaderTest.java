package ai.eliza.plugins.messages;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;
import static org.robolectric.Shadows.shadowOf;

import android.Manifest;
import android.app.AppOpsManager;
import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.pm.ProviderInfo;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.CancellationSignal;
import android.os.Process;

import com.getcapacitor.JSObject;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

/**
 * SmsProviderReader against fake SMS, MMS and conversation providers: one row over a read bound
 * comes back content-free with its reason, and the rest of the page and its cursor go on.
 */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 29, manifest = Config.NONE)
public final class SmsProviderReaderTest {
 static void require(boolean yes, String what) { if (!yes) throw new AssertionError(what); }

 /** Rows by table: "sms", "mms", "conversations", "canonical", "part:<mid>", "addr:<mid>". */
 static final Map<String, List<Map<String, Object>>> tables = new HashMap<>();
 static final List<String> scheduledQueries = new ArrayList<>();
 static boolean denyScheduledMms;
 static final ScheduledMessageReader.Window RECAP = new ScheduledMessageReader.Window(1001, 5001);
 static Map<String, Object> row(Object... pairs) {
  Map<String, Object> row = new HashMap<>();
  for (int i = 0; i < pairs.length; i += 2) row.put((String) pairs[i], pairs[i + 1]);
  return row;
 }
 static void add(String table, Map<String, Object> row) { tables.computeIfAbsent(table, k -> new ArrayList<>()).add(row); }

 public static final class Provider extends ContentProvider {
  @Override public boolean onCreate() { return true; }
  @Override public Cursor query(Uri uri, String[] projection, String selection, String[] args, String order) {
   List<String> path = uri.getPathSegments();
   String table; String match = null, key = null;
   if (path.isEmpty() && selection != null && selection.startsWith("date >= ? AND date < ?")) {
    return scheduledRows(uri.getAuthority(), projection, selection, args, order);
   }
   if ("sms".equals(uri.getAuthority()) && path.equals(List.of("inbox"))) {
    require(Arrays.equals(projection, new String[] { "address" }) || Arrays.equals(projection, new String[] { "address", "thread_id" }), "sender read requests no body");
    require("date DESC, _id DESC".equals(order), "sender read requests newest first and breaks ties");
    MatrixCursor cursor = new MatrixCursor(projection);
    tables.getOrDefault("sms", List.of()).stream()
     .filter(r -> Integer.valueOf(SmsRecords.INBOX).equals(r.get("type")))
     .sorted(java.util.Comparator.<Map<String, Object>>comparingLong(r -> (Long) r.get("date"))
      .thenComparingLong(r -> (Long) r.get("_id")).reversed())
     .forEach(r -> cursor.addRow(Arrays.stream(projection).map(r::get).toArray()));
    return cursor;
   } else if ("mms-sms".equals(uri.getAuthority())) {
    table = path.get(0).equals("conversations") ? "conversations" : "canonical";
    if (table.equals("canonical")) key = "_id";
   } else if ("sms".equals(uri.getAuthority())) { table = "sms"; key = "thread_id"; match = args[0]; }
   else if (path.isEmpty()) { table = "mms"; key = "thread_id"; match = args[0]; }
   else if (path.get(0).equals("part")) {
    table = "part:" + args[0];
    require(Arrays.equals(projection, new String[] { "_id", "ct", "text" }), "MMS read never projects the attachment path");
    if (!scheduledQueries.isEmpty()) scheduledQueries.add(table);
   }
   else table = "addr:" + path.get(0);
   // A page cursor's "date < N" bound (the fixtures have no equal dates).
   java.util.regex.Matcher bound = java.util.regex.Pattern.compile("date < ([0-9]+)").matcher(selection == null ? "" : selection);
   long before = bound.find() ? Long.parseLong(bound.group(1)) : Long.MAX_VALUE;
   MatrixCursor cursor = new MatrixCursor(projection);
   for (Map<String, Object> r : tables.getOrDefault(table, new ArrayList<>())) {
    if (match != null && !match.equals(String.valueOf(r.get(key)))) continue;
    if (r.get("date") instanceof Long && (Long) r.get("date") >= before) continue;
    if (table.equals("canonical") && !Arrays.asList(args).contains(String.valueOf(r.get(key)))) continue;
    Object[] values = new Object[projection.length];
    for (int i = 0; i < projection.length; i++) values[i] = r.get(projection[i]);
    cursor.addRow(values);
   }
   return cursor;
  }
  @Override public String getType(Uri uri) { return null; }
  @Override public Uri insert(Uri uri, ContentValues values) { throw new UnsupportedOperationException(); }
  @Override public int delete(Uri uri, String selection, String[] args) { throw new UnsupportedOperationException(); }
  @Override public int update(Uri uri, ContentValues values, String selection, String[] args) { throw new UnsupportedOperationException(); }
  @Override public android.os.ParcelFileDescriptor openFile(Uri uri, String mode) { throw new AssertionError("No attachment bytes may be opened"); }
  private Cursor scheduledRows(String table, String[] projection, String selection, String[] args, String order) {
   scheduledQueries.add(table);
   String box = table.equals("sms") ? "type" : "msg_box";
   require(("date >= ? AND date < ? AND " + box + " IN (1,2)").equals(selection), "window query excludes unsettled messages");
   require("date DESC, _id DESC".equals(order), "newest settled rows first");
   require(!Arrays.asList(projection).contains("address") && !Arrays.asList(projection).contains("read"), "recap projects neither addresses nor read state");
   if (table.equals("mms") && denyScheduledMms) throw new SecurityException("MMS provider refused access");
   long start = Long.parseLong(args[0]), end = Long.parseLong(args[1]);
   MatrixCursor cursor = new MatrixCursor(projection);
   tables.getOrDefault(table, List.of()).stream()
    .filter(r -> {
     long date = (Long) r.get("date");
     int type = (Integer) r.get(box);
     return date >= start && date < end && (type == SmsRecords.INBOX || type == SmsRecords.SENT);
    })
    .sorted(Comparator.<Map<String, Object>>comparingLong(r -> (Long) r.get("date"))
     .thenComparingLong(r -> (Long) r.get("_id")).reversed())
    .forEach(r -> cursor.addRow(Arrays.stream(projection).map(r::get).toArray()));
   return cursor;
  }
 }

 @Before public void providers() {
  tables.clear();
  scheduledQueries.clear();
  denyScheduledMms = false;
  // One registration per authority: the rows are shared through the static tables.
  for (String authority : new String[] { "sms", "mms", "mms-sms" }) {
   ProviderInfo info = new ProviderInfo();
   info.authority = authority;
   Robolectric.buildContentProvider(Provider.class).create(info);
  }
 }
 static void sms(long id, long thread, long date, String body) {
  add("sms", row("_id", id, "thread_id", thread, "address", "+15555550100", "body", body, "date", date, "type", SmsRecords.INBOX, "status", -1, "read", 1, "sub_id", 1));
 }
 static void incomplete(JSONObject row, String id, String reason, int keys) {
  require(row.optString("id").equals(id), id + " in page order");
  require(row.optBoolean("incomplete") && row.optString("reason").equals(reason), id + " is " + reason);
  require(row.length() == keys && !row.has("body") && !row.has("addresses") && !row.has("snippet"), id + " carries no content");
 }

 private static void settledMms(long id, long seconds, int box) {
  add("mms", row("_id", id, "thread_id", 4L, "date", seconds, "msg_box", box));
 }

 private static ScheduledMessageReader.Result recap() {
  return ScheduledMessageReader.read(RuntimeEnvironment.getApplication(), RECAP, () -> true, new CancellationSignal());
 }

 @Test public void scheduledRecapReadsSettledLocalDaySmsAndMmsWithoutAttachmentBytes() {
  shadowOf(RuntimeEnvironment.getApplication()).grantPermissions(Manifest.permission.READ_SMS);
  sms(1, 4, 1000, "before");
  sms(2, 4, 1001, "since midnight");
  sms(3, 4, 5001, "at cutoff");
  add("sms", row("_id", 4L, "thread_id", 4L, "date", 5000L, "type", SmsRecords.SENT, "body", "sent\nreply"));
  add("sms", row("_id", 5L, "thread_id", 4L, "date", 3000L, "type", SmsRecords.DRAFT, "body", "private draft"));
  add("sms", row("_id", 6L, "thread_id", 4L, "date", 3000L, "type", SmsRecords.OUTBOX, "body", "pending draft"));
  add("sms", row("_id", 7L, "thread_id", 4L, "date", 3000L, "type", SmsRecords.FAILED, "body", "unsent text"));
  settledMms(1, 1, SmsRecords.INBOX);
  settledMms(2, 2, SmsRecords.INBOX);
  settledMms(3, 5, SmsRecords.SENT);
  settledMms(4, 3, SmsRecords.DRAFT);
  settledMms(5, 6, SmsRecords.INBOX);
  add("part:2", row("_id", 2L, "ct", "text/plain", "text", "received picture"));
  add("part:2", row("_id", 3L, "ct", "image/jpeg", "_data", "/data/private-message-attachment"));
  add("part:3", row("_id", 4L, "ct", "text/plain", "text", "sent photo\u202e"));
  assertEquals(new ScheduledMessageReader.Snapshot(List.of(
   new ScheduledMessageReader.Text("mms:3", "thread:4", ScheduledMessageReader.Kind.MMS, ScheduledMessageReader.Direction.OUTGOING, 5000, "sent photo", 0),
   new ScheduledMessageReader.Text("sms:4", "thread:4", ScheduledMessageReader.Kind.SMS, ScheduledMessageReader.Direction.OUTGOING, 5000, "sent reply", 0),
   new ScheduledMessageReader.Text("mms:2", "thread:4", ScheduledMessageReader.Kind.MMS, ScheduledMessageReader.Direction.INCOMING, 2000, "received picture", 1),
   new ScheduledMessageReader.Text("sms:2", "thread:4", ScheduledMessageReader.Kind.SMS, ScheduledMessageReader.Direction.INCOMING, 1001, "since midnight", 0)), false), recap());
  assertEquals(List.of("sms", "mms", "part:3", "part:2"), scheduledQueries);
  assertThrows(IllegalArgumentException.class, () -> new ScheduledMessageReader.Window(0, 27 * 60 * 60 * 1000L));
 }

 @Test public void scheduledRecapReportsIncompleteContentAndCapsTheResult() {
  shadowOf(RuntimeEnvironment.getApplication()).grantPermissions(Manifest.permission.READ_SMS);
  sms(1, 4, 1200, "other conversation text");
  settledMms(1, 4, SmsRecords.INBOX);
  add("part:1", row("_id", 1L, "ct", "text/plain", "_data", "/data/private-message-text"));
  assertEquals(new ScheduledMessageReader.Snapshot(List.of(new ScheduledMessageReader.Text(
   "sms:1", "thread:4", ScheduledMessageReader.Kind.SMS, ScheduledMessageReader.Direction.INCOMING, 1200, "other conversation text", 0)), true), recap());
  tables.get("mms").clear();
  sms(2, 4, 4900, "x".repeat(499) + "🌕 and more");
  ScheduledMessageReader.Snapshot clipped = (ScheduledMessageReader.Snapshot) recap();
  require(clipped.partial(), "clipping is reported as partial");
  assertEquals("x".repeat(499), clipped.texts().get(0).body());
  tables.get("sms").clear();
  for (int i = 1; i <= 51; i++) sms(i, 4, 1100L + i, "other conversation text");
  ScheduledMessageReader.Snapshot capped = (ScheduledMessageReader.Snapshot) recap();
  require(capped.partial(), "dropping rows is reported as partial");
  assertEquals(50, capped.texts().size());
  assertEquals("sms:2", capped.texts().get(49).id());
 }

 @Test public void scheduledRecapWithholdsAllContentWhenAndroidDeniesOrTheScopeEnds() {
  var app = RuntimeEnvironment.getApplication();
  shadowOf(app).denyPermissions(Manifest.permission.READ_SMS);
  sms(1, 4, 2000, "owner message");
  assertEquals(new ScheduledMessageReader.Unavailable(ScheduledMessageReader.Reason.PERMISSION_DENIED), recap());
  assertEquals(List.of(), scheduledQueries);
  shadowOf(app).grantPermissions(Manifest.permission.READ_SMS);
  var appOps = shadowOf(app.getSystemService(AppOpsManager.class));
  appOps.setMode(AppOpsManager.OPSTR_READ_SMS, Process.myUid(), app.getPackageName(), AppOpsManager.MODE_IGNORED);
  assertEquals(new ScheduledMessageReader.Unavailable(ScheduledMessageReader.Reason.PERMISSION_DENIED), recap());
  assertEquals(List.of(), scheduledQueries);
  appOps.setMode(AppOpsManager.OPSTR_READ_SMS, Process.myUid(), app.getPackageName(), AppOpsManager.MODE_ALLOWED);
  assertEquals(new ScheduledMessageReader.Unavailable(ScheduledMessageReader.Reason.SCOPE_ENDED),
   ScheduledMessageReader.read(app, RECAP, () -> false, new CancellationSignal()));
  assertEquals(List.of(), scheduledQueries);
  denyScheduledMms = true;
  assertEquals(new ScheduledMessageReader.Unavailable(ScheduledMessageReader.Reason.PERMISSION_DENIED), recap());
  assertEquals(List.of("sms", "mms"), scheduledQueries);
  denyScheduledMms = false;
  scheduledQueries.clear();
  assertEquals(new ScheduledMessageReader.Unavailable(ScheduledMessageReader.Reason.SCOPE_ENDED),
   ScheduledMessageReader.read(app, RECAP, () -> !scheduledQueries.contains("mms"), new CancellationSignal()));
  assertEquals(List.of("sms", "mms"), scheduledQueries);
 }

 @Test public void latestIncomingSenderIgnoresOutgoingAndDoesNotReadBodies() {
  add("sms", row("_id", 1L, "date", 2000L, "address", "+15555550111", "type", SmsRecords.INBOX));
  add("sms", row("_id", 3L, "date", 3000L, "thread_id", 42L, "address", "+1 (555) 555-0123", "type", SmsRecords.INBOX));
  add("sms", row("_id", 2L, "date", 3000L, "address", "+15555550234", "type", SmsRecords.INBOX));
  add("sms", row("_id", 4L, "date", 4000L, "address", "+15555550345", "type", 2));
  JSObject result = SmsProviderReader.latestIncomingSender(RuntimeEnvironment.getApplication(), new CancellationSignal(), false);
  require(result.length() == 2 && "found".equals(result.optString("status")), "one limited result");
  require("0123".equals(result.optString("numberEnding")), "newest inbound sender suffix");
  JSObject address = SmsProviderReader.latestIncomingSender(RuntimeEnvironment.getApplication(), new CancellationSignal(), true);
  require(address.length() == 3 && "thread:42".equals(address.optString("threadId")) && !address.has("numberEnding") && "+15555550123".equals(address.optString("address")), "complete newest incoming sender");
 }

 @Test public void latestIncomingSenderDistinguishesEmptyFromMissingSender() {
  JSObject empty = SmsProviderReader.latestIncomingSender(RuntimeEnvironment.getApplication(), new CancellationSignal(), false);
  require(empty.length() == 1 && "empty".equals(empty.optString("status")), "empty inbox is explicit");
  add("sms", row("_id", 1L, "date", 1000L, "type", SmsRecords.INBOX));
  JSObject missing = SmsProviderReader.latestIncomingSender(RuntimeEnvironment.getApplication(), new CancellationSignal(), false);
  require(missing.length() == 1 && "sender-unavailable".equals(missing.optString("status")), "missing sender is explicit");
 }

 @Test public void oneLongSmsLeavesTheRestOfTheConversationReadable() throws Exception {
  sms(3, 4, 3000, "see you soon");
  sms(2, 4, 2000, "x".repeat(2500));
  sms(1, 4, 1000, "hello");
  JSObject page = SmsProviderReader.messages(RuntimeEnvironment.getApplication(), 4, 50, 0, null, new CancellationSignal());
  JSONArray rows = page.getJSONArray("messages");
  require(rows.length() == 3, "every row reported");
  require(rows.getJSONObject(0).getString("body").equals("see you soon"), "newer row readable");
  incomplete(rows.getJSONObject(1), "sms:2", "body-too-long", 6);
  require(rows.getJSONObject(1).getString("threadId").equals("thread:4") && rows.getJSONObject(1).getLong("date") == 2000, "keeps thread and date");
  require(rows.getJSONObject(2).getString("body").equals("hello"), "older row readable");
  require(page.isNull("next"), "no further page");

  // The cursor advances past the incomplete row.
  JSObject first = SmsProviderReader.messages(RuntimeEnvironment.getApplication(), 4, 2, 0, null, new CancellationSignal());
  require(first.getString("next").equals("2000:sms:2"), "cursor at the incomplete row");
  JSObject second = SmsProviderReader.messages(RuntimeEnvironment.getApplication(), 4, 2, 0, SmsPageCursor.parse(first.getString("next"), false), new CancellationSignal());
  JSONArray rest = second.getJSONArray("messages");
  require(rest.length() == 1 && rest.getJSONObject(0).getString("id").equals("sms:1"), "next page goes on");
 }

 @Test public void aGroupOverTheAddressBoundIsAnIncompleteThread() throws Exception {
  StringBuilder members = new StringBuilder();
  for (int i = 10; i < 31; i++) members.append(i == 10 ? "" : " ").append(i);
  add("conversations", row("_id", 5L, "date", 5000L, "message_count", 3, "recipient_ids", members.toString(), "snippet", "group", "read", 1));
  add("conversations", row("_id", 4L, "date", 4000L, "message_count", 2, "recipient_ids", "1", "snippet", "hi", "read", 0));
  add("canonical", row("_id", 1L, "address", "+15555550100"));
  JSObject page = SmsProviderReader.threads(RuntimeEnvironment.getApplication(), 50, 0, null, new CancellationSignal());
  JSONArray rows = page.getJSONArray("threads");
  require(rows.length() == 2, "both threads reported");
  incomplete(rows.getJSONObject(0), "thread:5", "too-many-addresses", 4);
  require(rows.getJSONObject(0).getLong("date") == 5000, "keeps date");
  JSONObject thread = rows.getJSONObject(1);
  require(thread.getString("id").equals("thread:4") && thread.getJSONArray("addresses").getString(0).equals("+15555550100"), "small thread readable");
  require(thread.getBoolean("unread") && thread.getString("snippet").equals("hi"), "small thread complete");
 }

 @Test public void anMmsWithTooManyPartsIsIncomplete() throws Exception {
  add("mms", row("_id", 7L, "thread_id", 6L, "date", 7L, "msg_box", SmsRecords.INBOX, "read", 1, "sub_id", 1));
  add("mms", row("_id", 8L, "thread_id", 6L, "date", 8L, "msg_box", SmsRecords.INBOX, "read", 1, "sub_id", 1));
  for (int i = 0; i < 33; i++) add("part:7", row("_id", (long) i, "ct", "text/plain", "text", "part " + i));
  add("part:8", row("_id", 40L, "ct", "text/plain", "text", "photo later"));
  add("part:8", row("_id", 41L, "ct", "image/jpeg"));
  add("addr:8", row("address", "+15555550101", "type", 137));
  add("addr:8", row("address", "insert-address-token", "type", 151));
  JSObject page = SmsProviderReader.messages(RuntimeEnvironment.getApplication(), 6, 50, 0, null, new CancellationSignal());
  JSONArray rows = page.getJSONArray("messages");
  require(rows.length() == 2, "both messages reported");
  JSONObject readable = rows.getJSONObject(0);
  require(readable.getString("id").equals("mms:8") && readable.getString("body").equals("photo later") && readable.getInt("attachments") == 1, "small MMS readable");
  require(readable.getJSONArray("addresses").length() == 1 && readable.getJSONArray("addresses").getString(0).equals("+15555550101"), "sender only");
  incomplete(rows.getJSONObject(1), "mms:7", "too-many-parts", 6);
  require(rows.getJSONObject(1).getString("kind").equals("mms") && rows.getJSONObject(1).getLong("date") == 7000, "keeps kind and date");
 }

 @Test public void anUnavailableProviderStillFailsTheRead() {
  var app = RuntimeEnvironment.getApplication();
  shadowOf(app).grantPermissions(Manifest.permission.READ_SMS);
  assertEquals(new ScheduledMessageReader.Snapshot(List.of(), false), recap());
  ProviderInfo info = new ProviderInfo();
  info.authority = "sms";
  Robolectric.buildContentProvider(Missing.class).create(info);
  assertThrows(IllegalStateException.class, () -> SmsProviderReader.messages(app, 4, 50, 0, null, new CancellationSignal()));
  assertEquals(new ScheduledMessageReader.Unavailable(ScheduledMessageReader.Reason.PROVIDER_UNAVAILABLE), recap());
 }
 public static final class Missing extends ContentProvider {
  @Override public boolean onCreate() { return true; }
  @Override public Cursor query(Uri uri, String[] projection, String selection, String[] args, String order) { return null; }
  @Override public String getType(Uri uri) { return null; }
  @Override public Uri insert(Uri uri, ContentValues values) { return null; }
  @Override public int delete(Uri uri, String selection, String[] args) { return 0; }
  @Override public int update(Uri uri, ContentValues values, String selection, String[] args) { return 0; }
 }

 @Test public void aContactNameOfOnlyUnicodeSpacesFallsBackToTheNumber() {
  var app = RuntimeEnvironment.getApplication();
  shadowOf(app).grantPermissions(Manifest.permission.READ_CONTACTS);
  ProviderInfo info = new ProviderInfo();
  info.authority = android.provider.ContactsContract.AUTHORITY;
  Robolectric.buildContentProvider(BlankNameContacts.class).create(info);
  require(MmsStore.contactName(app, "+15555550100") == null, "unicode-blank contact name is no name");
  require(MmsStore.contactName(app, "\u2003") == null, "unicode-blank number is not looked up");
 }
 public static final class BlankNameContacts extends ContentProvider {
  @Override public boolean onCreate() { return true; }
  @Override public Cursor query(Uri uri, String[] projection, String selection, String[] args, String order) {
   MatrixCursor cursor = new MatrixCursor(projection);
   cursor.addRow(new Object[] { "\u00a0\u202f" });
   return cursor;
  }
  @Override public String getType(Uri uri) { return null; }
  @Override public Uri insert(Uri uri, ContentValues values) { return null; }
  @Override public int delete(Uri uri, String selection, String[] args) { return 0; }
  @Override public int update(Uri uri, ContentValues values, String selection, String[] args) { return 0; }
 }
}
