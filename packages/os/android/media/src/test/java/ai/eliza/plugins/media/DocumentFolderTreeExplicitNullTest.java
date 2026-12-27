package ai.eliza.plugins.media;

import static org.junit.Assert.assertEquals;

import android.content.Context;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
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

  @Test
  public void emptyIdsAreMissingNotDuplicates() throws Exception {
    JSONArray nulls = outcomes("[{\"id\":null},{\"id\":null}]");
    assertEquals(2, nulls.length());
    assertOutcome(nulls, 0, "revoked", "Reload this folder.");
    assertOutcome(nulls, 1, "revoked", "Reload this folder.");

    JSONArray mixed = outcomes("[{\"id\":null},{}]");
    assertEquals(2, mixed.length());
    assertOutcome(mixed, 0, "revoked", "Reload this folder.");
    assertOutcome(mixed, 1, "revoked", "Reload this folder.");

    JSONArray repeated = outcomes("[{\"id\":\"x\"},{\"id\":\"x\"}]");
    assertEquals(2, repeated.length());
    assertOutcome(repeated, 0, "revoked", "Reload this folder.");
    assertOutcome(repeated, 1, "unsupported", "Duplicate selection.");
  }

  /** No saved root, so every item is unresolved and reported missing/reload. */
  private static JSONArray outcomes(String items) throws Exception {
    Context context = RuntimeEnvironment.getApplication();
    context
        .getSharedPreferences("explicit-null-test", Context.MODE_PRIVATE)
        .edit()
        .clear()
        .commit();
    DocumentFolderTree tree = new DocumentFolderTree(context, "explicit-null-test", uri -> "");
    JSObject result = tree.changeMany(new JSArray(items), "delete", true, null);
    return result.getJSONArray("outcomes");
  }

  private static void assertOutcome(JSONArray outcomes, int index, String status, String message)
      throws Exception {
    JSONObject outcome = outcomes.getJSONObject(index);
    assertEquals(status, outcome.getString("status"));
    assertEquals(message, outcome.getString("message"));
  }
}
