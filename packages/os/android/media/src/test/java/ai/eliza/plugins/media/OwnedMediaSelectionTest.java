package ai.eliza.plugins.media;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import org.junit.Test;

/** The share type of several items keeps their common family, whatever case a provider used. */
public final class OwnedMediaSelectionTest {
  @Test public void aShareKeepsItsFamilyAcrossMimeCase() {
    assertEquals("image/*", OwnedMediaSelection.shareType("image/png", "IMAGE/JPEG"));
    assertEquals("video/*", OwnedMediaSelection.shareType("video/mp4", "Video/WebM"));
    assertEquals("image/png", OwnedMediaSelection.shareType(null, "IMAGE/PNG"));
    assertEquals("image/png", OwnedMediaSelection.shareType("IMAGE/PNG", "image/png"));
    assertEquals("*/*", OwnedMediaSelection.shareType("image/png", "video/mp4"));
    assertNull(OwnedMediaSelection.shareType(null, null));
  }
}
