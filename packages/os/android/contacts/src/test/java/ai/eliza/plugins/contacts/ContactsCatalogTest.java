package ai.eliza.plugins.contacts;

import static org.junit.Assert.assertEquals;

import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 29, manifest = Config.NONE)
public final class ContactsCatalogTest {
  @Test public void aSearchOfOnlyUnicodeSpacesListsEveryContact() {
    assertEquals(ContactsCatalog.searchUri(""), ContactsCatalog.searchUri("\u00a0\u202f"));
    assertEquals(ContactsCatalog.searchUri("Ada"), ContactsCatalog.searchUri("\u00a0Ada\u202f"));
  }
}
