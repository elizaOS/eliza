// spec/os/android/notificationMirror.md, "Story: Mirror only the notifications I allowed"; spec/os/android/notificationMirror.md, "Story: Show only current notices from apps I picked"; spec/os/android/notificationMirror.md, "Story: Keep a short private history only while I allow it"; spec/os/android/notificationMirror.md, "Story: Act on exactly the notice I see"
package ai.eliza.plugins.notifications;

import java.util.HashSet;
import java.util.List;
import java.util.Map;
import org.json.JSONArray;

public final class MirrorDecisions {
  private static List<String> names(JSONArray values) {
    return values.toList().stream().map(String.class::cast).toList();
  }

  private static boolean choose(JSONArray row) {
    try {
      NotificationMirrorPolicy.checkSelection(names(row.getJSONArray(1)),
          new HashSet<>(names(row.getJSONArray(2))), Map.of("chat", !row.getBoolean(3)));
      return true;
    } catch (NotificationMirrorPolicy.Rejected refused) {
      return false;
    }
  }

  private static boolean decide(JSONArray row) {
    return switch (row.getString(0)) {
      case "choose" -> choose(row);
      case "collect" -> NotificationMirrorPolicy.active(row.getBoolean(1), row.getBoolean(2), row.getBoolean(3));
      case "history" -> NotificationMirrorPolicy.keepsHistory(
          row.getBoolean(1), row.getBoolean(2), row.getBoolean(3), row.getBoolean(4));
      case "retain" -> NotificationMirrorPolicy.retained(row.getLong(1), row.getLong(2));
      case "admit" -> NotificationMirrorPolicy.admits(
          row.getBoolean(1), row.getBoolean(2), row.getBoolean(3), row.getBoolean(4));
      case "hide" -> NotificationMirrorPolicy.hidden(row.getBoolean(1), row.getBoolean(2));
      case "open" -> NotificationMirrorPolicy.canOpen(
          row.getBoolean(1), row.getBoolean(2), row.getInt(3), row.getInt(4));
      case "same" -> NotificationMirrorPolicy.samePosting(
          row.getString(1), row.getLong(2), row.getString(3), row.getLong(4));
      default -> throw new IllegalArgumentException(row.getString(0));
    };
  }

  public static void main(String[] args) {
    JSONArray cases = new JSONArray(args[0]);
    JSONArray answers = new JSONArray();
    for (int i = 0; i < cases.length(); ++i) answers.put(decide(cases.getJSONArray(i)));
    System.out.println(answers);
  }
}
