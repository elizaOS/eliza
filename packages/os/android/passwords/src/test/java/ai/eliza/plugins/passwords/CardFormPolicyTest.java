package ai.eliza.plugins.passwords;

import java.util.Collections;
import java.util.Map;
import java.util.Set;
import org.json.JSONObject;
import org.junit.Test;
import static org.junit.Assert.*;

public final class CardFormPolicyTest {
  private static final String HOST = "ai.eliza.host";
  private static final String BROWSER = "org.trusted.browser";
  private static final PasswordFormPolicy.BrowserTrust TRUST = BROWSER::equals;

  private static PasswordFormPolicy.Node webField(String id, String domain, String scheme, String fieldOrigin, String autocomplete) {
    PasswordFormPolicy.Node node = new PasswordFormPolicy.Node();
    node.id = id;
    node.webDomain = domain;
    node.webScheme = scheme;
    node.fieldOrigin = fieldOrigin;
    node.htmlAutocomplete = autocomplete;
    node.text = true;
    node.visible = true;
    return node;
  }

  private static PasswordFormPolicy.Node appField(String id, String hint) {
    PasswordFormPolicy.Node node = new PasswordFormPolicy.Node();
    node.id = id;
    node.hints = Collections.singletonList(hint);
    node.text = true;
    node.visible = true;
    return node;
  }

  @Test public void cardAutofillDisabledByDefaultPreservesLoginOnlyPolicy() {
    PasswordFormPolicy.Node root = new PasswordFormPolicy.Node();
    root.add(webField("cc-num", "shop.example.com", "https", "https://shop.example.com", "cc-number"));
    root.add(webField("cc-name", "shop.example.com", "https", "https://shop.example.com", "cc-name"));

    try {
      PasswordFormPolicy.evaluate(BROWSER, HOST, false, root, TRUST, false);
      fail("Expected default evaluation without autofillCards to reject card-only form");
    } catch (PasswordFormPolicy.Rejected expected) {
      assertEquals("No password field", expected.getMessage());
    }
  }

  @Test public void detectsWebCreditCardAndAddressFormWithExactHttpsOrigin() throws Exception {
    PasswordFormPolicy.Node root = new PasswordFormPolicy.Node();
    root.topOrigin = "https://shop.example.com:8443";
    root.add(webField("f-num", "shop.example.com", "https", "https://shop.example.com:8443", "billing cc-number"));
    root.add(webField("f-name", "shop.example.com", "https", "https://shop.example.com:8443", "cc-name"));
    root.add(webField("f-exp-m", "shop.example.com", "https", "https://shop.example.com:8443", "cc-exp-month"));
    root.add(webField("f-exp-y", "shop.example.com", "https", "https://shop.example.com:8443", "cc-exp-year"));
    root.add(webField("f-csc", "shop.example.com", "https", "https://shop.example.com:8443", "cc-csc"));
    root.add(webField("f-zip", "shop.example.com", "https", "https://shop.example.com:8443", "billing postal-code"));
    root.add(webField("f-addr", "shop.example.com", "https", "https://shop.example.com:8443", "street-address"));
    root.add(webField("f-city", "shop.example.com", "https", "https://shop.example.com:8443", "address-level2"));
    root.add(webField("f-state", "shop.example.com", "https", "https://shop.example.com:8443", "address-level1"));
    root.add(webField("f-country", "shop.example.com", "https", "https://shop.example.com:8443", "country-name"));

    PasswordFormPolicy.Target target = PasswordFormPolicy.evaluate(HOST, HOST, true, root, TRUST, false, true);
    assertTrue(target.isCard());
    assertTrue(target.web());
    assertEquals("https://shop.example.com:8443", target.webOrigin);
    assertEquals("f-num", target.cardNumberId);
    assertEquals("f-name", target.cardholderNameId);
    assertEquals("f-exp-m", target.expiryMonthId);
    assertEquals("f-exp-y", target.expiryYearId);
    assertEquals("f-csc", target.cvvId);
    assertEquals("f-zip", target.postalCodeId);
    assertEquals("f-addr", target.streetAddressId);
    assertEquals("f-city", target.addressLocalityId);
    assertEquals("f-state", target.addressRegionId);
    assertEquals("f-country", target.addressCountryId);
    assertEquals(10, target.autofillIds().size());
  }

  @Test public void rejectsCrossOriginCardFieldOrInsecureSchemeOrHostNativeUi() {
    // Cross-origin CSC field in an iframe must reject the entire card form.
    PasswordFormPolicy.Node cross = new PasswordFormPolicy.Node();
    cross.add(webField("f-num", "shop.example.com", "https", "https://shop.example.com", "cc-number"));
    cross.add(webField("f-csc", "shop.example.com", "https", "https://evil.example.com", "cc-csc"));
    try {
      PasswordFormPolicy.evaluate(BROWSER, HOST, false, cross, TRUST, false, true);
      fail("Expected cross-origin field to be rejected");
    } catch (PasswordFormPolicy.Rejected expected) {
      assertEquals("Cross-origin frame", expected.getMessage());
    }

    // Insecure HTTP rejected.
    PasswordFormPolicy.Node http = new PasswordFormPolicy.Node();
    http.add(webField("f-num", "shop.example.com", "http", "http://shop.example.com", "cc-number"));
    try {
      PasswordFormPolicy.evaluate(BROWSER, HOST, false, http, TRUST, false, true);
      fail("Expected HTTP origin to be rejected");
    } catch (PasswordFormPolicy.Rejected expected) {
      assertEquals("Insecure origin", expected.getMessage());
    }

    // Host's own native UI is never filled, even for cards.
    PasswordFormPolicy.Node nativeHost = new PasswordFormPolicy.Node();
    nativeHost.add(appField("f-num", "creditCardNumber"));
    try {
      PasswordFormPolicy.evaluate(HOST, HOST, true, nativeHost, TRUST, false, true);
      fail("Expected host native UI to be rejected");
    } catch (PasswordFormPolicy.Rejected expected) {
      assertEquals("Host interface is never filled", expected.getMessage());
    }
  }

  // spec/os/android/passwords/autofill.md, "A form with a card box is never a sign-in"
  @Test public void sendsACheckoutWithAMaskedSecurityCodeToTheCardPathOnly() throws Exception {
    PasswordFormPolicy.Node root = new PasswordFormPolicy.Node();
    PasswordFormPolicy.Node number = webField("f-num", "shop.example.com", "https", "https://shop.example.com", "cc-number");
    PasswordFormPolicy.Node code = webField("f-csc", "shop.example.com", "https", "https://shop.example.com", "cc-csc");
    code.htmlType = "password";
    number.value = "4242424242424242";
    code.value = "739";
    root.add(number).add(code);

    PasswordFormPolicy.Target target = PasswordFormPolicy.evaluate(BROWSER, HOST, false, root, TRUST, false, true);
    assertTrue(target.isCard());
    assertEquals("f-num", target.cardNumberId);
    assertEquals("f-csc", target.cvvId);
    assertNull(target.passwordId);

    for (boolean forSave : new boolean[]{false, true}) {
      try {
        PasswordFormPolicy.evaluate(BROWSER, HOST, false, root, TRUST, forSave, forSave);
        fail("Expected a checkout never to be a sign-in");
      } catch (PasswordFormPolicy.Rejected expected) {
        assertEquals("Card form", expected.getMessage());
      }
    }
  }

  // spec/os/android/passwords/vault.md, "A card security code is kept, asked for and filled only when the host opts in"
  @Test public void offersAndFillsTheSecurityCodeBoxOnlyForAHostThatKeepsCodes() throws Exception {
    PasswordFormPolicy.Node root = new PasswordFormPolicy.Node();
    for (String token : new String[]{"cc-number", "cc-name", "cc-exp", "cc-csc", "street-address"})
      root.add(webField(token, "shop.example.com", "https", "https://shop.example.com", token));
    PasswordFormPolicy.Target target = PasswordFormPolicy.evaluate(BROWSER, HOST, false, root, TRUST, false, true);
    JSONObject record = new JSONObject().put("cardNumber", "4532148803436464").put("cardholderName", "Ada")
      .put("expiryMonth", 5).put("expiryYear", 2029).put("cvv", "737").put("billingAddress", "");

    Map<Object, String> closed = CardFill.values(record, target, false);
    assertEquals(Map.of("cc-number", "4532148803436464", "cc-name", "Ada", "cc-exp", "05/29"), closed);
    assertEquals(Set.of("cc-number", "cc-name", "cc-exp", "street-address"), Set.copyOf(CardFill.offeredIds(target, false)));

    Map<Object, String> open = CardFill.values(record, target, true);
    assertEquals("737", open.get("cc-csc"));
    assertEquals(4, open.size());
    assertTrue(CardFill.offeredIds(target, true).contains("cc-csc"));
  }

  @Test public void detectsNativeAndroidAppCardFormWhenEnabled() throws Exception {
    PasswordFormPolicy.Node root = new PasswordFormPolicy.Node();
    root.add(appField("a-num", "creditCardNumber"));
    root.add(appField("a-exp", "creditCardExpirationDate"));
    root.add(appField("a-zip", "postalCode"));

    PasswordFormPolicy.Target target = PasswordFormPolicy.evaluate("com.shop.app", HOST, false, root, TRUST, false, true);
    assertTrue(target.isCard());
    assertFalse(target.web());
    assertEquals("com.shop.app", target.appPackage);
    assertEquals("a-num", target.cardNumberId);
    assertEquals("a-exp", target.expiryId);
    assertEquals("a-zip", target.postalCodeId);
  }
}
