package ai.eliza.plugins.browsersurface;

import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertThrows;

import org.junit.Test;

public final class BrowserTabHostConfigTest {
  private static BrowserTabHostConfig.Builder builder() {
    return BrowserTabHostConfig.builder("review", "review_private_", "review")
        .hostScheme("owner").autofillExtras(new BrowserAutofillExtras("review.field", "review.top"));
  }

  @Test public void aHostNameOfOnlyUnicodeSpacesIsNoName() {
    assertThrows(IllegalArgumentException.class,
        () -> builder().names("\u00A0\u202F", "host", "browser").build());
    assertThrows(IllegalArgumentException.class, () -> builder().logTag("\u2003").build());
    assertNotNull(builder().names("app", "host", "browser").logTag("tag").build());
  }
}
