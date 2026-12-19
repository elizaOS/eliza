// spec/os/android/media/catalog.md, "A scope change or lifecycle retirement advances the permission epoch and clears the cursor table"; spec/os/android/media/editCopy.md, "Recovery observes the unique owned row before it settles anything"; spec/os/android/media/photoReplace.md, "Recovery restores only damage it can attribute to this operation"; spec/os/android/media/albums.md, "Missing, replaced or unreadable media is withheld but stays a member"
package ai.eliza.plugins.media;

import static org.junit.Assert.*;

import android.Manifest;
import android.app.Application;
import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import java.io.File;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.UUID;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.Shadows;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 30, manifest = Config.NONE)
public final class PhotoRecoveryTest {
  private static final OwnedMediaConfig CONFIG = OwnedMediaConfig.builder("recovery")
      .edits("Pictures/Review/", "edit-").captures("Pictures/Review/", "capture-").build();

  @Test public void changedPermissionAndBackgroundRetireOutstandingReads() {
    Application app = RuntimeEnvironment.getApplication();
    Shadows.shadowOf(app).grantPermissions(Manifest.permission.READ_EXTERNAL_STORAGE,
        app.getPackageName() + ".DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION");
    try (PermittedMediaCatalog catalog = new PermittedMediaCatalog(app, false, () -> {})) {
      long first = catalog.readTicket();
      catalog.requireReadTicket(first);
      Shadows.shadowOf(app).denyPermissions(Manifest.permission.READ_EXTERNAL_STORAGE);
      assertThrows(SecurityException.class, () -> catalog.requireReadTicket(first));
      Shadows.shadowOf(app).grantPermissions(Manifest.permission.READ_EXTERNAL_STORAGE);
      long next = catalog.readTicket();
      assertTrue(next > first);
      assertThrows(SecurityException.class, () -> catalog.requireReadTicket(first));
      catalog.foreground(false);
      assertThrows(SecurityException.class, catalog::readTicket);
      catalog.foreground(true);
      assertThrows(SecurityException.class, () -> catalog.requireReadTicket(next));
      catalog.requireReadTicket(catalog.readTicket());
    }
  }

  public static final class Library extends ContentProvider {
    int queries;
    boolean present = true;
    long generation = 1;
    @Override public boolean onCreate() { return true; }
    @Override public String getType(Uri uri) { return "image/png"; }
    @Override public Cursor query(Uri uri, String[] projection, String where, String[] args, String order) {
      queries++;
      MatrixCursor rows = new MatrixCursor(projection);
      if (!present) return rows;
      if (projection.length == 2) rows.addRow(new Object[] {91L, 0});
      else rows.newRow().add("_id", 91L).add("date_added", 100L).add("_size", 4L)
          .add("generation_added", generation).add("media_type", 1).add("generation_modified", generation);
      return rows;
    }
    @Override public int delete(Uri uri, String where, String[] args) { throw new AssertionError(uri); }
    @Override public Uri insert(Uri uri, ContentValues values) { throw new AssertionError(uri); }
    @Override public int update(Uri uri, ContentValues values, String where, String[] args) { throw new AssertionError(uri); }
  }

  @Test public void hiddenAlbumRowsReappearOnlyWithTheirOriginalIdentity() throws Exception {
    Application app = RuntimeEnvironment.getApplication();
    Shadows.shadowOf(app).grantPermissions(app.getPackageName() + ".DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION");
    Library provider = Robolectric.setupContentProvider(Library.class, "media");
    try (PermittedMediaCatalog catalog = new PermittedMediaCatalog(app, false, () -> {})) {
      OwnedMediaLibrary library = new OwnedMediaLibrary(app, CONFIG, null);
      OwnedAlbums albums = new OwnedAlbums(app, CONFIG, library, catalog);
      String revision = library.metadata("91", false).getString("mutationRevision");
      albums.change("create", null, null, "Trips", "91", revision, null);
      checkMembers(albums, 1);
      provider.present = false;
      checkMembers(albums, 0);
      provider.present = true;
      provider.generation = 2;
      checkMembers(albums, 0);
      provider.generation = 1;
      checkMembers(new OwnedAlbums(app, CONFIG, library, catalog), 1);
    }
  }

  private static void checkMembers(OwnedAlbums albums, int expected) throws Exception {
    JSONObject row = albums.albums().getJSONArray("items").getJSONObject(0);
    assertEquals("Trips", row.getString("name"));
    assertEquals(expected, row.getInt("count"));
    assertEquals(expected, row.getJSONArray("memberIds").length());
    if (expected > 0) assertEquals("91", row.getJSONArray("memberIds").getString(0));
  }

  @Test public void terminalCopiesSurviveReopenWithoutAnotherProviderLookup() throws Exception {
    Context app = RuntimeEnvironment.getApplication();
    SharedPreferences journal = app.getSharedPreferences(CONFIG.preferences("photo-edit-results"), 0);
    Library provider = Robolectric.setupContentProvider(Library.class, "media");
    String incomplete = UUID.randomUUID().toString();
    String saved = UUID.randomUUID().toString();
    String savedWithoutId = UUID.randomUUID().toString();
    String failed = UUID.randomUUID().toString();
    assertTrue(journal.edit()
        .putString(incomplete, new JSONObject().put("status", "incomplete").toString())
        .putString(saved, new JSONObject().put("status", "saved").put("id", "73").toString())
        .putString(savedWithoutId, new JSONObject().put("status", "saved").toString())
        .putString(failed, new JSONObject().put("status", "failed").toString()).commit());
    OwnedPhotoEdits edits = new OwnedPhotoEdits(app, CONFIG);
    assertEquals("not-started", edits.result(UUID.randomUUID().toString()).getString("status"));
    JSONObject recovered = edits.result(incomplete);
    assertEquals("saved", recovered.getString("status"));
    assertEquals("91", recovered.getString("id"));
    assertEquals("91", new OwnedPhotoEdits(app, CONFIG).result(incomplete).getString("id"));
    assertEquals("saved", edits.result(saved).getString("status"));
    assertEquals("73", edits.result(saved).getString("id"));
    JSONObject savedRow = edits.result(savedWithoutId);
    assertEquals("saved", savedRow.getString("status"));
    assertFalse(savedRow.has("id"));
    assertEquals("failed", edits.result(failed).getString("status"));
    assertEquals("failed", new OwnedPhotoEdits(app, CONFIG).result(failed).getString("status"));
    assertEquals(1, provider.queries);
  }

  private static String digest(byte[] bytes) throws Exception {
    return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
  }

  @Test public void restoreOnlyAnInterruptedEditAndKeepUnrelatedBytes() throws Exception {
    Context app = RuntimeEnvironment.getApplication();
    SharedPreferences journal = app.getSharedPreferences(CONFIG.preferences("photo-edit-results"), 0);
    File directory = new File(app.getFilesDir(), "photo-replace-backups");
    Files.createDirectories(directory.toPath());
    String token = UUID.randomUUID().toString();
    File target = new File(app.getFilesDir(), "photo.png");
    File original = new File(directory, token + ".original");
    File edited = new File(directory, token + ".edited");
    byte[] before = {1, 2, 3, 4};
    byte[] after = {9, 8, 7};
    byte[] unrelated = {5, 6};
    Files.write(original.toPath(), before);
    Files.write(edited.toPath(), after);
    Files.write(target.toPath(), unrelated);
    Uri uri = Uri.fromFile(target);
    OwnedPhotoEdits.SourceAccess access = new OwnedPhotoEdits.SourceAccess() {
      public boolean accepts(String id) { return id.equals("73"); }
      public Uri source(String id) { return uri; }
      public String revision(String id) { return Long.toString(target.lastModified()); }
    };
    JSONObject pending = new JSONObject().put("replace", true).put("status", "writing")
        .put("id", "73").put("target", uri.toString()).put("original", digest(before))
        .put("edited", digest(after)).put("backup", original.getName()).put("editBackup", edited.getName());
    assertTrue(journal.edit().putString(token, pending.toString()).commit());
    assertEquals("unknown", new OwnedPhotoEdits(app, CONFIG, access).result(token).getString("status"));
    assertArrayEquals(unrelated, Files.readAllBytes(target.toPath()));
    assertTrue(original.isFile());
    assertTrue(edited.isFile());
    Files.write(target.toPath(), new byte[] {9, 8});
    assertEquals("failed", new OwnedPhotoEdits(app, CONFIG, access).result(token).getString("status"));
    assertArrayEquals(before, Files.readAllBytes(target.toPath()));
    assertFalse(original.exists());
    assertFalse(edited.exists());
    assertEquals("failed", new OwnedPhotoEdits(app, CONFIG, access).result(token).getString("status"));
  }
}
