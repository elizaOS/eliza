package android.net;

import java.net.URI;
import java.util.Objects;

public final class Uri {
  private final String raw;
  private final URI uri;

  private Uri(String raw) {
    this.raw = raw;
    this.uri = URI.create(raw);
  }

  public static Uri parse(String value) { return new Uri(value); }
  public String getScheme() { return uri.getScheme(); }
  public String getAuthority() { return uri.getRawAuthority(); }
  public String getPath() { return uri.getRawPath(); }

  @Override
  public boolean equals(Object other) {
    return other instanceof Uri that && Objects.equals(raw, that.raw);
  }

  @Override
  public int hashCode() { return Objects.hashCode(raw); }
}
