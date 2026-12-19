// spec/os/android/files/storage.md, "A listing or folder walk shows dot entries only when asked, and never the Trash under any spelling"
package ai.eliza.plugins.filesystem.browser;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import java.io.File;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public final class StorageBrowserResolveTest {
  @Rule public final TemporaryFolder volume = new TemporaryFolder();

  private StorageBrowser browser() {
    return new StorageBrowser(volume.getRoot(), ".Trash-test");
  }

  @Test public void theTrashIsRefusedUnderAnySpelling() {
    for (String path : new String[] {
        ".Trash-test", ".Trash-test/files/item", ".trash-test", ".TRASH-TEST/files/item"}) {
      assertThrows(path, IllegalArgumentException.class, () -> browser().resolve(path, false));
    }
  }

  @Test public void aSameNamedFolderBelowTheRootStaysOrdinary() throws Exception {
    File resolved = browser().resolve("sub/.Trash-test", false);
    assertEquals(".Trash-test", resolved.getName());
    assertEquals("sub", resolved.getParentFile().getName());
  }

  @Test public void aSiblingWhoseNameMerelyStartsWithTheTrashNameResolves() throws Exception {
    assertEquals(".Trash-test2", browser().resolve(".Trash-test2", false).getName());
  }

  @Test public void aNumberedFreeNameStaysWithinTheNameLimit() {
    String longName = "a".repeat(251) + ".txt";
    String numbered = StorageBrowser.freeName(longName, java.util.Set.of(longName), false);
    assertEquals(255, numbered.length());
    assertEquals(numbered, StorageBrowser.validName(numbered));
    org.junit.Assert.assertTrue(numbered.endsWith(" (1).txt"));
  }
}
