package ai.eliza.plugins.passwords;

import ai.eliza.plugins.securestore.nativeonly.PasswordVaultFrame;
import ai.eliza.plugins.securestore.nativeonly.PaymentCardRecords;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import static org.junit.Assert.*;

public final class PaymentCardVaultStoreTest {

  @Test public void validatesLuhnAndDetectsBrands() throws Exception {
    assertEquals("4532148803436464", PaymentCardRecords.normalizeAndValidatePan("4532 1488 0343 6464"));
    assertEquals("4532148803436464", PaymentCardRecords.normalizeAndValidatePan("4532-1488-0343-6464"));
    assertEquals("visa", PaymentCardRecords.detectBrand("4532148803436464"));
    assertEquals("mastercard", PaymentCardRecords.detectBrand("5425233430109903"));
    assertEquals("mastercard", PaymentCardRecords.detectBrand("2221000000000009"));
    assertEquals("amex", PaymentCardRecords.detectBrand("378282246310005"));
    assertEquals("discover", PaymentCardRecords.detectBrand("6011111111111117"));
    assertEquals("jcb", PaymentCardRecords.detectBrand("3530111333300000"));
    assertEquals("diners", PaymentCardRecords.detectBrand("30569309025904"));

    // Invalid Luhn checksum must be rejected.
    assertFalse(PaymentCardRecords.isValidLuhn("4532148803436467"));
    try {
      PaymentCardRecords.normalizeAndValidatePan("4532 1488 0343 6467");
      fail("Expected invalid Luhn to throw");
    } catch (IOException expected) {
      assertEquals("Enter a valid card number", expected.getMessage());
    }

    // Too short / non-digit rejected.
    try {
      PaymentCardRecords.normalizeAndValidatePan("4111111");
      fail("Expected short PAN to throw");
    } catch (IOException expected) {
      assertEquals("Enter a valid card number", expected.getMessage());
    }
    try {
      PaymentCardRecords.normalizeAndValidatePan("4532-1488-ABCD-6467");
      fail("Expected alpha PAN to throw");
    } catch (IOException expected) {
      assertEquals("Enter a valid card number", expected.getMessage());
    }
  }

  @Test public void summaryNeverLeaksPanCvvPinOrNotes() throws Exception {
    JSONArray records = new JSONArray();
    String id = PaymentCardRecords.putCardRecord(records, null, new PaymentCardRecords.CardInput(
      "Work Amex", "3782-822463-10005", "Grace Hopper", 8, 28, "10001",
      "1234", "9988", "42 Wall St", "New York", "NY", "US",
      "secret note", Collections.singletonList("REC-01"), Collections.singletonList("sk-secret-1"), null), 1700000000L);

    JSONObject stored = records.getJSONObject(0);
    assertEquals(id, stored.getString("id"));
    assertEquals("378282246310005", stored.getString("cardNumber"));
    assertEquals(2028, stored.getInt("expiryYear"));

    JSONObject summary = PaymentCardRecords.summaryOf(stored);
    assertEquals(id, summary.getString("id"));
    assertEquals("Work Amex", summary.getString("label"));
    assertEquals("amex", summary.getString("brand"));
    assertEquals("0005", summary.getString("last4"));
    assertEquals("Grace Hopper", summary.getString("cardholderName"));
    assertEquals(8, summary.getInt("expiryMonth"));
    assertEquals(2028, summary.getInt("expiryYear"));
    assertEquals("10001", summary.getString("billingZip"));
    assertEquals(1L, summary.getLong("revision"));
    assertEquals(10, summary.length());

    assertFalse(summary.has("cardNumber"));
    assertFalse(summary.has("pan"));
    assertFalse(summary.has("cvv"));
    assertFalse(summary.has("cvc"));
    assertFalse(summary.has("pin"));
    assertFalse(summary.has("notes"));
    assertFalse(summary.has("recoveryCodes"));
    assertFalse(summary.has("apiKeys"));
    assertFalse(summary.has("billingAddress"));
    assertFalse(summary.toString().contains("378282246310005"));
    assertFalse(summary.toString().contains("secret note"));
  }

  @Test public void updatesMetadataPreservingPanAndEnforcesCapacity() throws Exception {
    JSONArray records = new JSONArray();
    String id = PaymentCardRecords.putCardRecord(records, null,
      PaymentCardRecords.CardInput.basic("Visa", "4532 1488 0343 6464", "Ada", 5, 2029, "94105"), 100L);

    PaymentCardRecords.putCardRecord(records, id,
      PaymentCardRecords.CardInput.basic("Visa Updated", null, "Ada L", 6, 2030, "94107"), 200L);
    JSONObject updated = records.getJSONObject(0);
    assertEquals("4532148803436464", updated.getString("cardNumber"));
    assertEquals("Visa Updated", updated.getString("label"));
    assertEquals(2L, updated.getLong("revision"));

    for (int i = 1; i < PaymentCardRecords.MAX_ENTRIES; i++) {
      PaymentCardRecords.putCardRecord(records, null,
        PaymentCardRecords.CardInput.basic("Card " + i, "4532148803436464", "Ada", 12, 2030, ""), 300L + i);
    }
    assertEquals(PaymentCardRecords.MAX_ENTRIES, records.length());
    try {
      PaymentCardRecords.putCardRecord(records, null,
        PaymentCardRecords.CardInput.basic("Overflow", "4532148803436464", "Ada", 12, 2030, ""), 999L);
      fail("Expected capacity limit to throw");
    } catch (IOException expected) {
      assertEquals("Card vault is full", expected.getMessage());
    }
  }

  @Test public void cardFrameUsesAesGcmWithDistinctAad() throws Exception {
    KeyGenerator gen = KeyGenerator.getInstance("AES");
    gen.init(256);
    SecretKey key = gen.generateKey();
    byte[] cardAad = "eliza.passwords.vault.v1:cards-v1".getBytes(StandardCharsets.UTF_8);
    byte[] passAad = "eliza.passwords.vault.v1".getBytes(StandardCharsets.UTF_8);
    byte[] plain = "[{\"id\":\"c1\",\"cardNumber\":\"4532148803436467\"}]".getBytes(StandardCharsets.UTF_8);

    byte[] sealed = PasswordVaultFrame.seal(key, cardAad, plain);
    assertArrayEquals(plain, PasswordVaultFrame.open(key, cardAad, sealed));
    try {
      PasswordVaultFrame.open(key, passAad, sealed);
      fail("Expected AAD mismatch to fail");
    } catch (Exception expected) {
      assertNotNull(expected);
    }
  }
}
