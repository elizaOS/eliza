package ai.eliza.plugins.browsersurface;

import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

/**
 * Counts consecutive HTTP sign-in challenges per host and realm in a tab.
 *
 * <p>A repeated challenge for the same host and realm means the previous
 * answer was not accepted, so that pair's count grows until the caller stops
 * prompting. A challenge from a different host or realm is a new sign-in, not
 * a retry: it starts again at one, however the tab reached it (a page link is
 * enough; no host-initiated load is needed). Counts are keyed by host and
 * realm, so interleaved challenges (a redirect chain alternating hosts, or
 * two realms on one host) still count each sequence up instead of resetting
 * one another. Once a document commits, the sequences that led to it have
 * ended, so the next challenge also starts at one. Pure JVM; no Android
 * types.
 */
final class BrowserHttpAuthAttempts {
  private final Map<String, Integer> attemptsByHostAndRealm = new HashMap<>();

  /** Records a challenge from {@code host} for {@code realm}; returns its 1-based attempt number. */
  int challenge(String host, String realm) {
    String askedHost = host == null ? "" : host.toLowerCase(Locale.ROOT);
    String askedRealm = realm == null ? "" : realm;
    String key = askedHost + "\0" + askedRealm;
    int attempts = attemptsByHostAndRealm.getOrDefault(key, 0) + 1;
    attemptsByHostAndRealm.put(key, attempts);
    return attempts;
  }

  /** A document committed: any earlier challenge sequences have ended. */
  void documentCommitted() {
    reset();
  }

  /** Forgets every sequence, as a host-initiated load does. */
  void reset() {
    attemptsByHostAndRealm.clear();
  }
}
