package ai.eliza.plugins.media;

import static org.junit.Assert.assertEquals;

import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35, manifest = Config.NONE)
public class DocumentFolderTreeExplicitNullTest {
  @Test
  public void explicitNullItemFieldsReadAsEmpty() throws Exception {
    JSONObject item = new JSONObject("{\"id\":null,\"expectedRevision\":null}");
    assertEquals("", DocumentFolderTree.opt(item, "id"));
    assertEquals("", DocumentFolderTree.opt(item, "expectedRevision"));
    assertEquals("", DocumentFolderTree.opt(new JSONObject("{}"), "id"));
    assertEquals("", DocumentFolderTree.opt(null, "id"));
    assertEquals("item-1", DocumentFolderTree.opt(new JSONObject("{\"id\":\"item-1\"}"), "id"));
  }
}
