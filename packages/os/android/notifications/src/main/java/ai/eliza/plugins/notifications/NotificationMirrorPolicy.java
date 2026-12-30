// spec/os/android/notificationMirror.md, "Story: Mirror only the notifications I allowed"; spec/os/android/notificationMirror.md, "Story: Show only current notices from apps I picked"; spec/os/android/notificationMirror.md, "Story: Keep a short private history only while I allow it"; spec/os/android/notificationMirror.md, "Story: Act on exactly the notice I see"
package ai.eliza.plugins.notifications;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.ToLongFunction;

/**
 * Framework-free decisions for the opt-in notification mirror. No notification content is kept
 * here.
 */
public final class NotificationMirrorPolicy {
  private NotificationMirrorPolicy() {}
  public static final int MAX_SELECTED_APPS = 20, MAX_ACTIVE = 100, MAX_HISTORY = 100,
                          LABEL_LIMIT = 120, TITLE_LIMIT = 200, TEXT_LIMIT = 2000;
  public static final long HISTORY_RETENTION_MS = 86_400_000L;
  public static final String INITIAL_POLICY =
      "{\"revision\":\"initial\",\"enabled\":false,\"history\":false,\"apps\":[]}";
  /** A refusal whose message is safe to show the owner. */
  public static final class Rejected extends IllegalArgumentException {
    public Rejected(String message) {
      super(message);
    }
  }
  /** Admits one active row: its selected app, or null when the row is not mirrored. */
  public interface Admit<T, A> {
    A admit(T row) throws Exception;
  }
  /**
   * The newest MAX_ACTIVE admitted rows with their apps, newest first. Older admitted rows are left
   * out, so a busy app never makes the whole list unreadable.
   */
  public static <T, A> List<Map.Entry<T, A>> newest(
      T[] rows, ToLongFunction<T> postTime, Admit<T, A> admit) throws Exception {
    T[] sorted = rows.clone();
    Arrays.sort(sorted, Comparator.comparingLong(postTime).reversed());
    List<Map.Entry<T, A>> out = new ArrayList<>();
    for (T row : sorted) {
      if (out.size() >= MAX_ACTIVE)
        break;
      A app = admit.admit(row);
      if (app != null)
        out.add(Map.entry(row, app));
    }
    return out;
  }
  /**
   * The listener may observe only while the owner enabled it, did not pause it and Android granted
   * access.
   */
  public static boolean active(boolean enabled, boolean paused, boolean granted) {
    return enabled && !paused && granted;
  }
  /**
   * History is kept only while the listener is active and the owner separately opted into history.
   */
  public static boolean keepsHistory(
      boolean granted, boolean enabled, boolean history, boolean paused) {
    return active(enabled, paused, granted) && history;
  }
  /**
   * Validates a requested app selection against the launcher choices currently visible to the
   * owner.
   * {@code previousSignatureValid} maps each previously selected package to whether its pinned
   * signing certificate still matches; a changed app must be removed and chosen again.
   */
  public static void checkSelection(
      List<String> requested, Set<String> visible, Map<String, Boolean> previousSignatureValid) {
    if (requested.size() > MAX_SELECTED_APPS)
      throw new Rejected("Choose at most " + MAX_SELECTED_APPS + " apps");
    Set<String> seen = new HashSet<>();
    for (String name : requested) {
      if (name == null || !visible.contains(name) || !seen.add(name))
        throw new Rejected("This app is unavailable");
      if (Boolean.FALSE.equals(previousSignatureValid.get(name)))
        throw new Rejected("Remove and select this changed app again");
    }
  }
  /**
   * Only another app's notification for the same user, from the package's own uid, with a
   * still-matching pinned signature.
   */
  public static boolean admits(boolean sameUser, boolean ownPackage, boolean uidMatches,
      boolean selectedWithValidSignature) {
    return sameUser && !ownPackage && uidMatches && selectedWithValidSignature;
  }
  /**
   * Content is hidden unless the owner allowed previews for the app and the notification is not
   * secret.
   */
  public static boolean hidden(boolean previewAllowed, boolean secret) {
    return !previewAllowed || secret;
  }
  // spec/os/android/notificationMirror.md, "A row handle exists only while collecting with a connected listener, and a new or replaced notice gets a fresh one"
  public static boolean samePosting(String key, long at, String currentKey, long currentAt) {
    return key.equals(currentKey) && at == currentAt;
  }
  /** Opening runs only the posting app's own content intent, never one created by another uid. */
  public static boolean canOpen(
      boolean secret, boolean hasContentIntent, int creatorUid, int notificationUid) {
    return !secret && hasContentIntent && creatorUid == notificationUid;
  }
  public static boolean retained(long recordedAt, long now) {
    return recordedAt <= now && recordedAt > now - HISTORY_RETENTION_MS;
  }
  public static String bounded(CharSequence value, int max) {
    String text = value == null ? "" : value.toString();
    if (text.length() <= max)
      return text;
    if (max < 1)
      return "";
    // Do not split a surrogate pair, a combining sequence, an emoji modifier,
    // a ZWJ sequence or a regional-indicator pair at the bound: drop the cluster.
    int end = Character.isHighSurrogate(text.charAt(max - 1)) ? max - 1 : max;
    while (end > 0) {
      if (Character.isHighSurrogate(text.charAt(end - 1))) {
        end--;
        continue;
      }
      if (text.charAt(end - 1) == '\u200D') {
        // Cut right after a ZWJ: drop the ZWJ and the cluster before it.
        end--;
        if (end > 0) end -= Character.charCount(text.codePointBefore(end));
        continue;
      }
      if (end < text.length()) {
        int next = text.codePointAt(end);
        int type = Character.getType(next);
        if (next == 0x200D || (next >= 0x1F3FB && next <= 0x1F3FF)
            || type == Character.NON_SPACING_MARK
            || type == Character.COMBINING_SPACING_MARK || type == Character.ENCLOSING_MARK) {
          // Cut inside a cluster: step back over the whole preceding code point,
          // so an astral base is never split from its mark.
          end -= Character.charCount(text.codePointBefore(end));
          continue;
        }
      }
      if (end >= 2 && isRegionalIndicator(text.codePointBefore(end))) {
        int indicators = 0, at = end;
        while (at >= 2 && isRegionalIndicator(text.codePointBefore(at))) {
          indicators++;
          at -= 2;
        }
        if (indicators % 2 == 1) {
          end -= 2;
          continue;
        }
      }
      break;
    }
    return text.substring(0, end);
  }
  private static boolean isRegionalIndicator(int codePoint) {
    return codePoint >= 0x1F1E6 && codePoint <= 0x1F1FF;
  }
}
