// spec/os/android/files/storage.md, "A category count totals the sizes its files record, and a file without one adds nothing"
package ai.eliza.plugins.filesystem.browser;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.provider.MediaStore;
import com.getcapacitor.JSObject;
import java.util.ArrayList;
import java.util.List;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35, manifest = Config.NONE)
public final class StorageCatalogQueryTest {
  private static final List<String> SELECTIONS = new ArrayList<>();
  private static final List<String[]> ARGUMENTS = new ArrayList<>();

  public static final class Media extends ContentProvider {
    @Override public boolean onCreate() { return true; }
    @Override public String getType(Uri uri) { return null; }
    @Override public Cursor query(Uri uri, String[] projection, String selection, String[] arguments, String order) {
      SELECTIONS.add(selection);
      ARGUMENTS.add(arguments);
      MatrixCursor cursor = new MatrixCursor(projection);
      cursor.addRow(new Object[] {"Download/", "photo", "image_png", -5L, 1L});
      return cursor;
    }
    @Override public Uri insert(Uri uri, ContentValues values) { return null; }
    @Override public int delete(Uri uri, String selection, String[] arguments) { return 0; }
    @Override public int update(Uri uri, ContentValues values, String selection, String[] arguments) { return 0; }
  }

  @Before public void provider() {
    SELECTIONS.clear();
    ARGUMENTS.clear();
    Robolectric.setupContentProvider(Media.class, MediaStore.AUTHORITY);
  }

  @Test public void aMimePrefixMatchesOnlyTheTypesItNamesAndListsNoNegativeSize() {
    JSObject found = StorageCatalog.query(
        RuntimeEnvironment.getApplication().getContentResolver(), null, "image_", false, null, 0, 0);
    assertTrue(SELECTIONS.get(0).contains("mime_type LIKE ? ESCAPE '\\'"));
    assertEquals("image\\_%", ARGUMENTS.get(0)[0]);
    assertEquals(0L, found.optJSONArray("entries").optJSONObject(0).optLong("size", -1L));
  }
}
