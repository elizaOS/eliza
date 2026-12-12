package ai.eliza.plugins.calendar.read;

import android.content.ContentResolver;
import android.database.Cursor;
import android.database.Rows;
import android.net.Uri;
import java.time.Instant;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;

public final class SelectedCalendarReaderTest extends ContentResolver {
  private static final String START = "2026-03-08T05:00:00.000Z";
  private static final String END = "2026-03-09T04:00:00.000Z";
  private static final String DAY = "2026-03-08T00:00:00.000Z";
  private static final String NEXT_DAY = "2026-03-09T00:00:00.000Z";

  private static long millis(String timestamp) {
    return Instant.parse(timestamp).toEpochMilli();
  }

  @Override public Cursor query(Uri uri, String[] fields, String where, String[] args, String order) {
    if (!List.of(args).equals(List.of("7"))) throw new AssertionError("Unreviewed calendar");
    if (uri.value.equals("calendars")) {
      if (!where.equals("_id IN (?)")) throw new AssertionError(where);
      return new Rows(List.<Object[]>of(new Object[]{7}));
    }
    long begin = millis(START), end = millis(END), day = millis(DAY), next = millis(NEXT_DAY);
    if (!uri.value.equals("instances/" + day + "/" + end)) throw new AssertionError(uri);
    if (!where.contains("calendar_id IN (?)") || !where.contains("deleted=0")
        || !where.contains("allDay=0 AND begin<" + end + " AND (end>" + begin)
        || !where.contains("allDay=1 AND begin<" + next + " AND (end>" + day))
      throw new AssertionError(where);
    if (!List.of(fields).equals(List.of("event_id", "calendar_id", "title", "begin", "end", "allDay")))
      throw new AssertionError("Unexpected event fields");
    return new Rows(List.of(
        new Object[]{1, 7, "Civil day", day, next, 1},
        new Object[]{2, 7, "Already ended", day, begin, 0},
        new Object[]{3, 7, "Timed event", begin, end, 0},
        new Object[]{4, 7, "Tomorrow", next, millis("2026-03-10T00:00:00.000Z"), 1},
        new Object[]{5, 7, "At the end", end, end, 0}));
  }

  private JSONArray read(int limit) throws Exception {
    return SelectedCalendarReader.readWorkflowRange(
        this, new JSONArray().put("7"), START, END, limit, "America/New_York");
  }

  public static void main(String[] args) throws Exception {
    SelectedCalendarReaderTest provider = new SelectedCalendarReaderTest();
    JSONArray events = provider.read(2);
    JSONArray expected = new JSONArray()
        .put(new JSONObject().put("id", "1").put("calendarId", "7").put("title", "Civil day")
            .put("start", DAY).put("end", NEXT_DAY).put("allDay", true))
        .put(new JSONObject().put("id", "3").put("calendarId", "7").put("title", "Timed event")
            .put("start", START).put("end", END).put("allDay", false));
    if (!expected.similar(events)) throw new AssertionError(events);
    try {
      provider.read(1);
      throw new AssertionError("Over-limit Calendar read returned a partial result");
    } catch (SelectedCalendarReader.TooMany expectedOverflow) {
      System.out.println("PASS selected Calendar reader: reviewed local day, timed bounds and event limit");
    }
  }
}
