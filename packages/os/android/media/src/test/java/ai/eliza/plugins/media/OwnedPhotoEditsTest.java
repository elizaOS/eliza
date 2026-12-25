package ai.eliza.plugins.media;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import org.json.JSONObject;
import org.junit.Test;

public class OwnedPhotoEditsTest {
  @Test public void anExplicitNullSavedIdIsNoIdLikeAnAbsentOne() throws Exception {
    assertNull(OwnedPhotoEdits.savedIdOf(new JSONObject("{\"status\":\"saved\",\"id\":null}")));
    assertNull(OwnedPhotoEdits.savedIdOf(new JSONObject("{\"status\":\"saved\"}")));
    assertEquals("42", OwnedPhotoEdits.savedIdOf(new JSONObject("{\"status\":\"saved\",\"id\":\"42\"}")));
  }
}
