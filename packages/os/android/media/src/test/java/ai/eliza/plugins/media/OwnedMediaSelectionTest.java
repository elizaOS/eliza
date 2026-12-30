package ai.eliza.plugins.media;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.fail;

import org.junit.Test;

/** A custom album name is a visible name, not unicode padding. */
public final class OwnedMediaSelectionTest {
  @Test public void anAlbumNameOfOnlyUnicodeSpacesIsNoName() {
    for (String blank : new String[] {"\u00a0\u2003", "\u3000", " \u202f ", "\u0001\u0002"}) {
      try {
        OwnedMediaSelection.albumName(blank);
        fail("unicode-space-only album name accepted");
      } catch (IllegalArgumentException expected) {
        // Refused like an empty name.
      }
    }
    assertEquals("Photos", OwnedMediaSelection.albumName("\u00a0Photos\u2003"));
    assertEquals("Photos", OwnedMediaSelection.albumName(" Photos "));
  }
}
