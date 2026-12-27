// spec/os/android/passwords/vault.md, "A card security code is kept, asked for and filled only when the host opts in"
package ai.eliza.plugins.securestore.nativeonly;

import android.os.Build;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Test;
import static org.junit.Assert.*;

public final class PaymentCardVaultInstrumentedTest {
  private static final byte[] AAD = "fixture-host/cards/v1".getBytes(StandardCharsets.UTF_8);
  private final File root = new File(InstrumentationRegistry.getInstrumentation().getTargetContext().getNoBackupFilesDir(), "cards-" + UUID.randomUUID());
  private final String alias = "eliza.cards-test." + UUID.randomUUID();

  private PaymentCardVaultStore store(boolean keepSecurityCode) throws Exception {
    return new PaymentCardVaultStore(root, alias, AAD, null, keepSecurityCode);
  }

  private static PaymentCardVaultStore.CardInput card(String label, String securityCode) {
    return new PaymentCardVaultStore.CardInput(label, "4532148803436464", "Synthetic Owner", 5, 2099, "94105",
      securityCode, null, "1 Main St", null, null, null, null, null, null, null);
  }

  @After public void remove() throws Exception {
    store(false).destroy();
    assertTrue(root.delete());
  }

  private static JSONObject only(PaymentCardVaultStore store) throws Exception {
    var records = store.exportEntries();
    assertEquals(1, records.length());
    return records.getJSONObject(0);
  }

  @Test public void aSuppliedCodeIsNeverWritten() throws Exception {
    PaymentCardVaultStore closed = store(false);
    String id = closed.saveCard(null, card("Synthetic", "737"));
    assertFalse(only(store(true)).has("cvv"));
    closed.commitCard(id, 1, card("Synthetic", "904"));
    assertFalse(only(store(true)).has("cvv"));
    assertFalse(only(closed).has("cvv"));
    assertEquals("1 Main St", only(closed).getString("billingAddress"));
  }

  @Test public void anEarlierCodeLeavesTheFileOnTheFirstReadAndStaysForAHostThatKeepsIt() throws Exception {
    PaymentCardVaultStore open = store(true);
    String id = open.saveCard(null, card("Synthetic", "737"));
    assertEquals("737", only(open).getString("cvv"));
    open.commitCard(id, 1, card("Renamed", null));
    assertEquals("737", only(store(true)).getString("cvv"));

    assertEquals("Renamed", store(false).entries().getJSONObject(0).getString("label"));
    JSONObject reread = only(store(true));
    assertFalse(reread.has("cvv"));
    assertEquals("4532148803436464", reread.getString("cardNumber"));
  }

  @Test public void aFailedRewriteStillOpensTheCardsWithoutTheCodeAndIsTriedAgain() throws Exception {
    store(true).saveCard(null, card("Synthetic", "737"));
    File blocked = new File(root, "cards.enc.new"), occupant = new File(blocked, "occupied");
    assertTrue(blocked.mkdir());
    assertTrue(occupant.createNewFile());
    PaymentCardVaultStore closed = store(false);
    assertFalse(only(closed).has("cvv"));
    assertEquals("Synthetic", closed.entries().getJSONObject(0).getString("label"));
    if (Build.VERSION.SDK_INT >= 30) assertEquals("737", only(store(true)).getString("cvv"));
    assertTrue(occupant.delete());
    assertTrue(blocked.delete());
    assertFalse(only(closed).has("cvv"));
    assertFalse(only(store(true)).has("cvv"));
  }
}
