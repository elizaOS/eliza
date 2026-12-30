package ai.eliza.plugins.messages;

import android.content.ContentResolver;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.os.CancellationSignal;
import android.provider.Telephony;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import org.json.JSONObject;

/**
 * Bounded reads of the Android SMS, MMS and conversation providers (READ_SMS). Pages hold at most
 * {@link SmsRecords#MAX_THREADS} threads or {@link SmsRecords#MAX_MESSAGES} messages, take the caller's
 * CancellationSignal, and never truncate a row they cannot report completely (a body above
 * {@link SmsRecords#MAX_BODY} characters, more than {@link SmsRecords#MAX_ADDRESSES} addresses, MMS text
 * stored as an attachment): that row is returned as {@link #incomplete} with only its ID, date and a
 * stable reason, and the rest of the page is still read. Drafts and attachment bytes are never read.
 */
public final class SmsProviderReader {
 private SmsProviderReader() {}
 private static final Uri CONVERSATIONS = Uri.parse("content://mms-sms/conversations?simple=true");
 private static final Uri CANONICAL_ADDRESSES = Uri.parse("content://mms-sms/canonical-addresses");
 private static final int MMS_FROM = 137;

 static Cursor query(ContentResolver resolver, Uri uri, String[] projection, String selection, String[] args, String order, CancellationSignal cancel) {
  return resolver.query(uri, projection, selection, args, order, cancel);
 }
 static long longAt(Cursor c, String column) { int i = c.getColumnIndex(column); return i < 0 || c.isNull(i) ? 0 : c.getLong(i); }
 static int intAt(Cursor c, String column, int otherwise) { int i = c.getColumnIndex(column); return i < 0 || c.isNull(i) ? otherwise : c.getInt(i); }
 static String textAt(Cursor c, String column) { int i = c.getColumnIndex(column); return i < 0 || c.isNull(i) ? null : c.getString(i); }

 /** A sender hint for the newest incoming SMS. This projection never requests a message body. */
 public static JSObject latestIncomingSender(Context context, CancellationSignal cancel, boolean includeAddress) {
  try (Cursor row = query(context.getContentResolver(), Telephony.Sms.Inbox.CONTENT_URI,
    includeAddress ? new String[] { Telephony.Sms.ADDRESS, Telephony.Sms.THREAD_ID } : new String[] { Telephony.Sms.ADDRESS }, null, null, "date DESC, _id DESC", cancel)) {
   if (row == null) throw new IllegalStateException("Messages provider unavailable");
   cancel.throwIfCanceled();
   JSObject result = new JSObject();
   if (!row.moveToFirst()) {
    result.put("status", "empty");
    return result;
   }
   cancel.throwIfCanceled();
   String address = textAt(row, Telephony.Sms.ADDRESS);
   if (address != null && address.matches("[0-9+(). -]+")) {
    String digits = address.replaceAll("[^0-9]", "");
    if (includeAddress) {
     String number = address.replaceAll("[(). -]", "");
     if (number.matches("\\+?[0-9]{2,20}")) {
      result.put("status", "found");
      result.put("address", number);
      long threadId = longAt(row, Telephony.Sms.THREAD_ID);
      if (threadId > 0) result.put("threadId", SmsRecords.threadId(threadId));
      return result;
     }
    } else if (digits.length() >= 4) {
     result.put("status", "found");
     result.put("numberEnding", digits.substring(digits.length() - 4));
     return result;
    }
   }
   result.put("status", "sender-unavailable");
   return result;
  }
 }

 /** A row that cannot be read completely; it holds no content and the owner opens it in the system messaging app. */
 static final class Incomplete extends Exception {
  final String reason;
  Incomplete(String reason) { super(reason, null, false, false); this.reason = reason; }
 }
 /** Stable reasons for {@link Incomplete}, shared with the contract's parsers. */
 static final String BODY_TOO_LONG = "body-too-long", ADDRESS_TOO_LONG = "address-too-long", TOO_MANY_ADDRESSES = "too-many-addresses",
  ADDRESS_UNAVAILABLE = "address-unavailable", TEXT_AS_ATTACHMENT = "text-as-attachment", TOO_MANY_PARTS = "too-many-parts";
 private static String complete(String value, int limit, String reason) throws Incomplete { if (value != null && value.length() > limit) throw new Incomplete(reason); return value == null ? "" : value; }
 /** The content-free form of a row: its ID and date (which keep the page order and cursor), and why it is incomplete. */
 private static JSObject incomplete(JSObject row, String reason) {
  JSObject out = new JSObject();
  for (String key : new String[] { "id", "kind", "threadId", "date" }) if (row.has(key)) out.put(key, row.opt(key));
  out.put("incomplete", true);
  out.put("reason", reason);
  return out;
 }

 /** Conversation threads, newest first, before an optional date (exclusive). */
 public static JSObject threads(Context context, int limit, long before, SmsPageCursor cursor, CancellationSignal cancel) {
  ContentResolver resolver = context.getContentResolver();
  JSArray rows = new JSArray();
  List<String[]> recipientIds = new ArrayList<>();
  List<JSObject> pending = new ArrayList<>();
  Set<String> ids = new HashSet<>();
  try (Cursor c = query(resolver, CONVERSATIONS, new String[] { "_id", "date", "message_count", "recipient_ids", "snippet", "read" },
    cursor != null ? cursor.predicate("thread", "date", "_id") : before > 0 ? "date < ?" : null, cursor == null && before > 0 ? new String[] { Long.toString(before) } : null, "date DESC, _id DESC", cancel)) {
   if (c == null) throw new IllegalStateException("Messages provider unavailable");
   while (c.moveToNext() && pending.size() < limit + 1) {
    cancel.throwIfCanceled();
    long id = longAt(c, "_id");
    if (id <= 0) continue;
    String raw = textAt(c, "recipient_ids");
    String[] members = raw == null || raw.trim().isEmpty() ? new String[0] : raw.trim().split("\\s+");
    JSObject row = new JSObject();
    row.put("id", SmsRecords.threadId(id));
    row.put("date", longAt(c, "date"));
    if (members.length > SmsRecords.MAX_ADDRESSES) { pending.add(incomplete(row, TOO_MANY_ADDRESSES)); recipientIds.add(null); continue; }
    for (String member : members) if (member.matches("[0-9]{1,18}")) ids.add(member);
    row.put("messageCount", Math.max(0, intAt(c, "message_count", 0)));
    row.put("snippet", SmsRecords.clip(textAt(c, "snippet"), 160));
    row.put("unread", intAt(c, "read", 1) == 0);
    pending.add(row); recipientIds.add(members);
   }
  }
  java.util.Map<String, String> addresses = canonicalAddresses(resolver, ids, cancel);
  for (int i = 0; i < pending.size(); i++) {
   if (recipientIds.get(i) == null) { rows.put(pending.get(i)); continue; }
   JSArray people = new JSArray();
   try {
    for (String member : recipientIds.get(i)) { String address = addresses.get(member); if (address == null) throw new Incomplete(ADDRESS_UNAVAILABLE); people.put(complete(address, 64, ADDRESS_TOO_LONG)); }
    pending.get(i).put("addresses", people);
    rows.put(pending.get(i));
   } catch (Incomplete partial) { rows.put(incomplete(pending.get(i), partial.reason)); }
  }
  JSObject value = new JSObject();
  boolean more = rows.length() > limit;
  if (more) rows.remove(rows.length()-1);
  value.put("threads", rows);
  JSObject last = rows.length() == 0 ? null : (JSObject) rows.opt(rows.length()-1);
  value.put("next", more && last != null ? new SmsPageCursor(last.optLong("date"), "thread", Long.parseLong(last.optString("id").substring(7))).toString() : JSONObject.NULL);
  return value;
 }
 private static java.util.Map<String, String> canonicalAddresses(ContentResolver resolver, Set<String> ids, CancellationSignal cancel) {
  java.util.Map<String, String> found = new java.util.HashMap<>();
  // Up to 50 threads x 20 members: chunked below SQLite's 999 bound-argument limit.
  List<String> all = new ArrayList<>(ids);
  for (int start = 0; start < all.size(); start += 500) {
   List<String> chunk = all.subList(start, Math.min(all.size(), start + 500));
   StringBuilder in = new StringBuilder();
   for (int i = 0; i < chunk.size(); i++) in.append(i == 0 ? "?" : ",?");
   try (Cursor c = query(resolver, CANONICAL_ADDRESSES, new String[] { "_id", "address" }, "_id IN (" + in + ")", chunk.toArray(new String[0]), null, cancel)) {
    if (c == null) throw new IllegalStateException("Address provider unavailable");
    while (c.moveToNext() && found.size() < ids.size()) found.put(Long.toString(longAt(c, "_id")), textAt(c, "address"));
   }
  }
  return found;
 }

 /** Messages of one thread, newest first, SMS and MMS merged, before an optional date (exclusive, milliseconds). */
 public static JSObject messages(Context context, long thread, int limit, long before, SmsPageCursor cursor, CancellationSignal cancel) {
  ContentResolver resolver = context.getContentResolver();
  List<JSObject> all = new ArrayList<>();
  String[] sms = { Telephony.Sms._ID, Telephony.Sms.ADDRESS, Telephony.Sms.BODY, Telephony.Sms.DATE, Telephony.Sms.TYPE, Telephony.Sms.STATUS, Telephony.Sms.READ, Telephony.Sms.SUBSCRIPTION_ID };
  String smsWhere = Telephony.Sms.THREAD_ID + " = ? AND " + Telephony.Sms.TYPE + " IN (1,2,4,5,6)" + (before > 0 ? " AND " + Telephony.Sms.DATE + " < ?" : "");
  if (cursor != null) smsWhere += " AND " + cursor.predicate("sms", Telephony.Sms.DATE, Telephony.Sms._ID);
  String[] smsArgs = before > 0 ? new String[] { Long.toString(thread), Long.toString(before) } : new String[] { Long.toString(thread) };
  try (Cursor c = query(resolver, Telephony.Sms.CONTENT_URI, sms, smsWhere, smsArgs, Telephony.Sms.DATE + " DESC, _id DESC", cancel)) {
   int taken = 0;
   if (c == null) throw new IllegalStateException("SMS provider unavailable");
   while (c.moveToNext() && taken < limit + 1) {
    cancel.throwIfCanceled();
    int type = intAt(c, Telephony.Sms.TYPE, 0), status = intAt(c, Telephony.Sms.STATUS, SmsSendJournal.STATUS_NONE);
    boolean read = intAt(c, Telephony.Sms.READ, 0) != 0;
    String direction = SmsRecords.direction(type), state = SmsRecords.smsStatus(type, status, read);
    if (direction == null || state == null) continue;
    JSObject row = message(false, longAt(c, Telephony.Sms._ID), thread, direction, state, longAt(c, Telephony.Sms.DATE), read, intAt(c, Telephony.Sms.SUBSCRIPTION_ID, -1));
    try {
     JSArray addresses = new JSArray(); String address = textAt(c, Telephony.Sms.ADDRESS); if (address != null) addresses.put(complete(address, 64, ADDRESS_TOO_LONG));
     row.put("addresses", addresses);
     row.put("body", complete(textAt(c, Telephony.Sms.BODY), SmsRecords.MAX_BODY, BODY_TOO_LONG));
     String report = SmsRecords.smsDeliveryReport(type, status);
     row.put("deliveryReport", report == null ? JSONObject.NULL : report);
     row.put("attachments", 0);
     all.add(row);
    } catch (Incomplete partial) { all.add(incomplete(row, partial.reason)); }
    taken++;
   }
  }
  String[] mms = { Telephony.Mms._ID, Telephony.Mms.DATE, Telephony.Mms.MESSAGE_BOX, Telephony.Mms.READ, Telephony.Mms.SUBSCRIPTION_ID };
  String mmsWhere = Telephony.Mms.THREAD_ID + " = ? AND " + Telephony.Mms.MESSAGE_BOX + " IN (1,2,4,5,6)" + (before > 0 ? " AND " + Telephony.Mms.DATE + " < ?" : "");
  if (cursor != null) mmsWhere += " AND " + cursor.predicate("mms", Telephony.Mms.DATE, Telephony.Mms._ID);
  String[] mmsArgs = before > 0 ? new String[] { Long.toString(thread), Long.toString((before + 999) / 1000) } : new String[] { Long.toString(thread) };
  List<JSObject> mmsRows = new ArrayList<>();
  try (Cursor c = query(resolver, Telephony.Mms.CONTENT_URI, mms, mmsWhere, mmsArgs, Telephony.Mms.DATE + " DESC, _id DESC", cancel)) {
   if (c == null) throw new IllegalStateException("MMS provider unavailable");
   while (c.moveToNext() && mmsRows.size() < limit + 1) {
    cancel.throwIfCanceled();
    int box = intAt(c, Telephony.Mms.MESSAGE_BOX, 0);
    boolean read = intAt(c, Telephony.Mms.READ, 0) != 0;
    String direction = SmsRecords.direction(box), state = SmsRecords.mmsStatus(box, read);
    if (direction == null || state == null) continue;
    long date = SmsRecords.mmsMillis(longAt(c, Telephony.Mms.DATE));
    if (before > 0 && date >= before) continue;
    mmsRows.add(message(true, longAt(c, Telephony.Mms._ID), thread, direction, state, date, read, intAt(c, Telephony.Mms.SUBSCRIPTION_ID, -1)));
   }
  }
  for (JSObject row : mmsRows) {
   try { mmsContent(resolver, row, cancel); all.add(row); }
   catch (Incomplete partial) { all.add(incomplete(row, partial.reason)); }
  }
  all.sort((a, b) -> SmsPageCursor.compare(a.optLong("date"), a.optString("kind"), Long.parseLong(a.optString("id").substring(4)), b.optLong("date"), b.optString("kind"), Long.parseLong(b.optString("id").substring(4))));
  JSArray rows = new JSArray();
  for (int i = 0; i < all.size() && i < limit; i++) rows.put(all.get(i));
  JSObject value = new JSObject();
  value.put("messages", rows);
  JSObject last = rows.length() == 0 ? null : (JSObject) rows.opt(rows.length()-1);
  value.put("next", all.size() > limit && last != null ? new SmsPageCursor(last.optLong("date"), last.optString("kind"), Long.parseLong(last.optString("id").substring(4))).toString() : JSONObject.NULL);
  return value;
 }
 private static JSObject message(boolean mms, long id, long thread, String direction, String status, long date, boolean read, int subscription) {
  JSObject row = new JSObject();
  row.put("id", SmsRecords.messageId(mms, id));
  row.put("kind", mms ? "mms" : "sms");
  row.put("threadId", SmsRecords.threadId(thread));
  row.put("direction", direction);
  row.put("status", status);
  row.put("date", date);
  row.put("read", read);
  row.put("subscriptionId", subscription >= 0 ? (Object) subscription : JSONObject.NULL);
  return row;
 }
 record MmsText(String body, int attachments) {}

 /** Text parts (bounded) and the attachment count of one MMS; attachment bytes are never read. */
 static MmsText mmsText(ContentResolver resolver, String id, CancellationSignal cancel) throws Incomplete {
  StringBuilder body = new StringBuilder(); int attachments = 0;
  try (Cursor c = query(resolver, Uri.parse("content://mms/part"), new String[] { "_id", "ct", "text" }, "mid = ?", new String[] { id }, null, cancel)) {
   if (c == null) throw new IllegalStateException("MMS parts unavailable");
   int seen = 0;
   while (c.moveToNext()) {
    cancel.throwIfCanceled();
    if (++seen > 32) throw new Incomplete(TOO_MANY_PARTS);
    String type = textAt(c, "ct");
    String essence = type == null ? null : type.split(";", 2)[0].trim().toLowerCase(java.util.Locale.ROOT);
    if ("text/plain".equals(essence)) { String text = textAt(c, "text"); if (text == null) throw new Incomplete(TEXT_AS_ATTACHMENT); complete(text, SmsRecords.MAX_BODY, BODY_TOO_LONG); body.append(body.length() == 0 ? "" : "\n").append(text); }
    else if (essence != null && !essence.isEmpty() && !"application/smil".equals(essence)) attachments++;
   }
  }
  return new MmsText(body.toString(), attachments);
 }
 private static void mmsContent(ContentResolver resolver, JSObject row, CancellationSignal cancel) throws Incomplete {
  String id = row.optString("id").substring(4);
  MmsText text = mmsText(resolver, id, cancel);
  JSArray addresses = new JSArray(); String direction = row.optString("direction");
  try (Cursor c = query(resolver, Uri.parse("content://mms/" + id + "/addr"), new String[] { "address", "type" }, null, null, null, cancel)) {
   if (c == null) throw new IllegalStateException("MMS addresses unavailable");
   while (c.moveToNext()) {
    if (addresses.length() >= SmsRecords.MAX_ADDRESSES) throw new Incomplete(TOO_MANY_ADDRESSES);
    int type = intAt(c, "type", 0); String address = textAt(c, "address");
    // Incoming: the sender. Outgoing: the recipients (to, cc, bcc), never this phone's own number.
    if (address == null || "insert-address-token".equals(address)) continue;
    if ("incoming".equals(direction) ? type == MMS_FROM : type != MMS_FROM) addresses.put(complete(address, 64, ADDRESS_TOO_LONG));
   }
  }
  row.put("addresses", addresses);
  row.put("body", complete(text.body(), SmsRecords.MAX_BODY, BODY_TOO_LONG));
  row.put("deliveryReport", JSONObject.NULL);
  row.put("attachments", text.attachments());
 }
}
