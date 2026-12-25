package ai.eliza.plugins.media;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

public class PhotoLibraryAccessTest {
  @Test public void anExplicitNullScopeIsDeniedLikeAnAbsentOne() throws Exception {
    assertFalse(PhotoLibraryAccess.readable(new JSONObject("{\"scope\":null}")));
    assertFalse(PhotoLibraryAccess.readable(new JSONObject("{}")));
    assertTrue(PhotoLibraryAccess.readable(new JSONObject("{\"scope\":\"full\"}")));
    JSONObject out = PhotoLibraryAccess.scope(
        new JSONObject("{\"scope\":null,\"images\":null,\"videos\":null}"), 34, false, "v1",
        new JSONObject());
    assertEquals("denied", out.getString("scope"));
    assertEquals("denied", out.getString("imageAccess"));
    assertEquals("denied", out.getString("videoAccess"));
  }
}
