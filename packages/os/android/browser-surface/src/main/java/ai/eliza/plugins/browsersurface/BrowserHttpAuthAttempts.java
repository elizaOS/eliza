package ai.eliza.plugins.browsersurface;

import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

final class BrowserHttpAuthAttempts {
  private final Map<String, Integer> attemptsByHostAndRealm = new HashMap<>();

  int challenge(String host, String realm) {
    String askedHost = host == null ? "" : host.toLowerCase(Locale.ROOT);
    String askedRealm = realm == null ? "" : realm;
    String key = askedHost + "\0" + askedRealm;
    int attempts = attemptsByHostAndRealm.getOrDefault(key, 0) + 1;
    attemptsByHostAndRealm.put(key, attempts);
    return attempts;
  }

  void reset() {
    attemptsByHostAndRealm.clear();
  }
}
