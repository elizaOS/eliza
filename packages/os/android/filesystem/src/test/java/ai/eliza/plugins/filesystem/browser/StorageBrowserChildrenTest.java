// spec/os/android/files/storage.md, "A listing or folder walk shows dot entries only when asked, and never the Trash under any spelling"
package ai.eliza.plugins.filesystem.browser;

import static org.junit.Assert.assertEquals;

import java.io.File;
import java.nio.file.Files;
import java.util.List;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35, manifest = Config.NONE)
public final class StorageBrowserChildrenTest {

  @Rule public final TemporaryFolder volume = new TemporaryFolder();

  private StorageBrowser browser() {
    return new StorageBrowser(volume.getRoot(), ".Trash-test");
  }

  private StorageBrowser.Row rowNamed(List<StorageBrowser.Row> rows, String name) {
    for (StorageBrowser.Row row : rows) if (row.name.equals(name)) return row;
    throw new AssertionError("no row named " + name);
  }

  @Test public void aFolderHoldingOnlyALinkReportsNoChildren() throws Exception {
    File folder = volume.newFolder("linked");
    File target = new File(volume.getRoot(), "target.txt");
    Files.write(target.toPath(), new byte[] {1});
    Files.createSymbolicLink(new File(folder, "shortcut.txt").toPath(), target.toPath());
    assertEquals(0, rowNamed(browser().list(""), "linked").children);
    assertEquals(0, browser().list("linked").size());
  }

  @Test public void aLinkBesideARealFileCountsOnlyTheFile() throws Exception {
    File folder = volume.newFolder("mixed");
    Files.write(new File(folder, "real.txt").toPath(), new byte[] {1});
    File target = new File(volume.getRoot(), "target.txt");
    Files.write(target.toPath(), new byte[] {1});
    Files.createSymbolicLink(new File(folder, "shortcut.txt").toPath(), target.toPath());
    assertEquals(1, rowNamed(browser().list(""), "mixed").children);
    assertEquals(1, browser().list("mixed").size());
  }

  @Test public void realFilesStillCount() throws Exception {
    File folder = volume.newFolder("plain");
    Files.write(new File(folder, "one.txt").toPath(), new byte[] {1});
    Files.write(new File(folder, "two.txt").toPath(), new byte[] {1});
    assertEquals(2, rowNamed(browser().list(""), "plain").children);
    assertEquals(2, browser().list("plain").size());
  }
}
