package ai.eliza.plugins.browsersurface;

import java.util.Locale;
import java.util.Objects;

/**
 * Counts consecutive HTTP sign-in challenges for one host and realm in a tab.
 *
 * <p>A repeated challenge for the same host and realm means the previous
 * answer was not accepted, so the count grows until the caller stops
 * prompting. A challenge from a different host or realm is a new sign-in, not
 * a retry: it starts again at one, however the tab reached it (a page link is
 * enough; no host-initiated load is needed). Once a document commits, the
 * sequence that led to it has ended, so the next challenge also starts at
 * one. Pure JVM; no Android types.
 */
final class BrowserHttpAuthAttempts {
  private String host;
  private String realm;
  private int attempts;

  /** Records a challenge from {@code host} for {@code realm}; returns its 1-based attempt number. */
  int challenge(String host, String realm) {
    String askedHost = host == null ? "" : host.toLowerCase(Locale.ROOT);
    String askedRealm = realm == null ? "" : realm;
    if (!askedHost.equals(this.host) || !Objects.equals(askedRealm, this.realm)) {
      this.host = askedHost;
      this.realm = askedRealm;
      attempts = 0;
    }
    return ++attempts;
  }

  /** A document committed: any earlier challenge sequence has ended. */
  void documentCommitted() {
    reset();
  }

  /** Forgets the current sequence, as a host-initiated load does. */
  void reset() {
    host = null;
    realm = null;
    attempts = 0;
  }
}
