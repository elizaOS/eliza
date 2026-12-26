// spec/os/android/files/storage.md, "A category count totals the sizes its files record, and a file without one adds nothing"
package ai.eliza.plugins.filesystem.browser;

import static org.junit.Assert.assertEquals;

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
public final class StorageCatalogFolderTest {
  private static final List<String[]> ARGUMENTS = new ArrayList<>();

  public static final class Media extends ContentProvider {
    @Override public boolean onCreate() { return true; }
    @Override public String getType(Uri uri) { return null; }
    @Override public Cursor query(Uri uri, String[] projection, String selection, String[] arguments, String order) {
      ARGUMENTS.add(arguments);
      MatrixCursor cursor = new MatrixCursor(projection);
      cursor.addRow(new Object[] {"Download/", "photo", "image/png", 1L, -5L});
      return cursor;
    }
    @Override public Uri insert(Uri uri, ContentValues values) { return null; }
    @Override public int delete(Uri uri, String selection, String[] arguments) { return 0; }
    @Override public int update(Uri uri, ContentValues values, String selection, String[] arguments) { return 0; }
  }

  @Before public void provider() {
    ARGUMENTS.clear();
    Robolectric.setupContentProvider(Media.class, MediaStore.AUTHORITY);
  }

  @Test public void aFolderSpelledWithSlashesStillNamesItsRowsAndListsNoNegativeTime() throws Exception {
    JSObject found = StorageCatalog.query(
        RuntimeEnvironment.getApplication().getContentResolver(), null, null, false, "/Download/", 0, 0);
    assertEquals("Download/%", ARGUMENTS.get(0)[0]);
    assertEquals(0L, found.optJSONArray("entries").optJSONObject(0).optLong("modified", -1L));
  }
}
