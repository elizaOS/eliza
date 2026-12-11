// spec/os/android/files/storage.md, "A listing or folder walk shows dot entries only when asked, and never the Trash under any spelling"
package ai.eliza.plugins.filesystem.browser;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.fail;

import java.io.File;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35, manifest = Config.NONE)
public final class StorageBrowserResolveTest {
  @Rule public final TemporaryFolder volume = new TemporaryFolder();

  @Test public void theTrashIsRefusedUnderAnySpelling() throws Exception {
    StorageBrowser browser = new StorageBrowser(volume.getRoot(), ".Trash-test");
    for (String path : new String[] {".Trash-test", ".TRASH-TEST", ".trash-test/files", ".TrAsH-tEsT/info/x.json"}) {
      try {
        browser.resolve(path, true);
        fail(path);
      } catch (IllegalArgumentException refused) {
      }
    }
    assertEquals(new File(volume.getRoot(), "Download"), browser.resolve("Download", true));
    assertEquals(new File(volume.getRoot(), ".hidden"), browser.resolve(".hidden", true));
  }
}
