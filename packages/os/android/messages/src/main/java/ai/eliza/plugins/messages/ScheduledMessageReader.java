package ai.eliza.plugins.messages;

import static ai.eliza.plugins.messages.SmsProviderReader.intAt;
import static ai.eliza.plugins.messages.SmsProviderReader.longAt;
import static ai.eliza.plugins.messages.SmsProviderReader.query;
import static ai.eliza.plugins.messages.SmsProviderReader.textAt;

import android.Manifest;
import android.content.ContentResolver;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteException;
import android.os.CancellationSignal;
import android.os.OperationCanceledException;
import android.provider.Telephony;
import androidx.core.content.PermissionChecker;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.function.BooleanSupplier;
import java.util.regex.Pattern;

/** Native-only source for a reviewed scheduled read. The caller supplies the occurrence's current scope. */
public final class ScheduledMessageReader {
 private static final long MAX_WINDOW_MILLIS = 26 * 60 * 60 * 1000L;
 private static final int MAX_ROWS = SmsRecords.MAX_MESSAGES;
 private static final int MAX_BODY = 500;
 private static final Pattern CONTROL = Pattern.compile("[\\p{Cc}\\p{Cf}&&[^\\r\\n\\t]]");
 private static final Pattern SPACE = Pattern.compile("[\\s\\p{Z}]+");

 private ScheduledMessageReader() {}

 /** The occurrence's half-open range in Unix epoch milliseconds. */
 public record Window(long startInclusive, long endExclusive) {
  public Window {
   if (startInclusive < 0 || endExclusive <= startInclusive || endExclusive - startInclusive > MAX_WINDOW_MILLIS) {
    throw new IllegalArgumentException("Expected a bounded occurrence window");
   }
  }
  boolean contains(long millis) { return millis >= startInclusive && millis < endExclusive; }
 }

 public enum Kind { SMS, MMS }
 public enum Direction { INCOMING, OUTGOING }
 public enum Reason { PERMISSION_DENIED, SCOPE_ENDED, PROVIDER_UNAVAILABLE }
 public record Text(String id, String threadId, Kind kind, Direction direction, long date, String body, int attachments) {}
 public sealed interface Result permits Snapshot, Unavailable {}
 public record Snapshot(List<Text> texts, boolean partial) implements Result {
  public Snapshot { texts = Collections.unmodifiableList(new ArrayList<>(texts)); }
 }
 public record Unavailable(Reason reason) implements Result {}

 private record Row(Kind kind, long id, long thread, Direction direction, long date, String body) {}

 /** Reads settled inbound and outbound texts in the supplied window, with no writes or address lookups. */
 public static Result read(Context context, Window window, BooleanSupplier current, CancellationSignal cancel) {
  List<Row> rows = new ArrayList<>();
  try {
   ContentResolver resolver = context.getContentResolver();
   check(context, current, cancel);
   boolean smsPartial = readRows(resolver, window, Kind.SMS, rows, cancel);
   check(context, current, cancel);
   boolean mmsPartial = readRows(resolver, window, Kind.MMS, rows, cancel);
   rows.sort((a, b) -> SmsPageCursor.compare(a.date(), provider(a.kind()), a.id(), b.date(), provider(b.kind()), b.id()));
   boolean partial = smsPartial || mmsPartial || rows.size() > MAX_ROWS;
   List<Text> texts = new ArrayList<>();
   for (Row row : rows.subList(0, Math.min(rows.size(), MAX_ROWS))) {
    try {
     String body = row.body();
     int attachments = 0;
     if (row.kind() == Kind.MMS) {
      check(context, current, cancel);
      SmsProviderReader.MmsText mms = SmsProviderReader.mmsText(resolver, Long.toString(row.id()), cancel);
      body = mms.body();
      attachments = mms.attachments();
      if (body.isEmpty() && attachments == 0) { partial = true; continue; }
     }
     if (body == null) { partial = true; continue; }
     String clean = SPACE.matcher(CONTROL.matcher(SmsRecords.clip(body, SmsRecords.MAX_BODY)).replaceAll("")).replaceAll(" ").trim();
     partial |= body.length() > SmsRecords.MAX_BODY || clean.length() > MAX_BODY;
     texts.add(new Text(SmsRecords.messageId(row.kind() == Kind.MMS, row.id()), SmsRecords.threadId(row.thread()),
        row.kind(), row.direction(), row.date(), SmsRecords.clip(clean, MAX_BODY), attachments));
    } catch (SmsProviderReader.Incomplete contentUnavailable) {
     partial = true;
    }
   }
   check(context, current, cancel);
   return new Snapshot(texts, partial);
  } catch (OperationCanceledException stopped) {
   return new Unavailable(Reason.SCOPE_ENDED);
  } catch (SecurityException denied) {
   return new Unavailable(Reason.PERMISSION_DENIED);
  } catch (IllegalStateException | SQLiteException unavailable) {
   return new Unavailable(Reason.PROVIDER_UNAVAILABLE);
  }
 }

 private static String provider(Kind kind) { return kind == Kind.SMS ? "sms" : "mms"; }

 private static void check(Context context, BooleanSupplier current, CancellationSignal cancel) {
  cancel.throwIfCanceled();
  if (!current.getAsBoolean()) throw new OperationCanceledException();
  if (PermissionChecker.checkSelfPermission(context, Manifest.permission.READ_SMS) != PermissionChecker.PERMISSION_GRANTED) {
   throw new SecurityException();
  }
 }

 private static long ceilSeconds(long millis) { return millis / 1000L + (millis % 1000L == 0 ? 0 : 1); }

 private static boolean readRows(ContentResolver resolver, Window window, Kind kind, List<Row> rows, CancellationSignal cancel) {
  boolean mms = kind == Kind.MMS;
  String box = mms ? Telephony.Mms.MESSAGE_BOX : Telephony.Sms.TYPE;
  String[] projection = mms ? new String[] { "_id", "thread_id", "date", box }
     : new String[] { "_id", "thread_id", "date", box, Telephony.Sms.BODY };
  String selection = "date >= ? AND date < ? AND " + box + " IN (1,2)";
  String[] bounds = { Long.toString(mms ? ceilSeconds(window.startInclusive()) : window.startInclusive()),
     Long.toString(mms ? ceilSeconds(window.endExclusive()) : window.endExclusive()) };
  try (Cursor cursor = query(resolver, mms ? Telephony.Mms.CONTENT_URI : Telephony.Sms.CONTENT_URI,
      projection, selection, bounds, "date DESC, _id DESC", cancel)) {
   if (cursor == null) throw new IllegalStateException("Messages provider unavailable");
   boolean partial = false;
   for (int visited = 0; cursor.moveToNext(); visited++) {
    cancel.throwIfCanceled();
    if (visited == MAX_ROWS) return true;
    long date = longAt(cursor, "date");
    if (mms) date = SmsRecords.mmsMillis(date);
    int type = intAt(cursor, box, 0);
    if (!window.contains(date) || (type != SmsRecords.INBOX && type != SmsRecords.SENT)) continue;
    long id = longAt(cursor, "_id"), thread = longAt(cursor, "thread_id");
    if (id <= 0 || thread <= 0) { partial = true; continue; }
    rows.add(new Row(kind, id, thread, type == SmsRecords.INBOX ? Direction.INCOMING : Direction.OUTGOING,
       date, mms ? null : textAt(cursor, Telephony.Sms.BODY)));
   }
   return partial;
  }
 }
}
