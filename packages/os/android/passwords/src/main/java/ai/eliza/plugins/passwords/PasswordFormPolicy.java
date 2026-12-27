package ai.eliza.plugins.passwords;

import ai.eliza.plugins.securestore.nativeonly.PasswordFacets;
import ai.eliza.plugins.securestore.nativeonly.PaymentCardNumber;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.Set;

/**
 * Pure fill/save admission for Android Autofill structures. Android types are converted to
 * {@link Node} by {@code AutofillStructures}; everything security-relevant is decided here so it
 * can be tested on a JVM.
 *
 * <p>Rules:
 * <ul>
 *   <li>The requesting package comes from the framework ({@code AssistStructure#getActivityComponent}),
 *   never from a caller-supplied value.</li>
 *   <li>Web content is accepted only from a trusted browser. Every web node and every login field
 *   must report the same HTTPS domain and an explicit native field origin; any second domain is treated as a cross-origin frame and
 *   the request is refused. Mixed native and web login fields are refused.</li>
 *   <li>When the host itself is the browser, its own WebView must also report the committed
 *   top-level origin ({@link #TOP_ORIGIN_EXTRA}); its host must equal the field domain, and the
 *   target is that exact origin, port included. Android's field metadata carries no port, so
 *   for other browsers the target is the default-port origin of the reported domain.</li>
 *   <li>A password field needs an explicit signal (autofill hint, HTML type or password input
 *   type). Page text, labels and ids are never used to classify the password field.</li>
 *   <li>The host's own native UI is never filled.</li>
 * </ul>
 */
public final class PasswordFormPolicy {
  private PasswordFormPolicy() {}
  /** Extra a host browser WebView puts on its own autofill node: the committed top-level origin. */
  public static final String TOP_ORIGIN_EXTRA = "ai.eliza.passwords.topOrigin";
  static final int MAX_DEPTH = 40, MAX_NODES = 1500;
  // android.text.InputType constants, inlined to keep this class Android-free.
  static final int CLASS_MASK = 0x0f, VARIATION_MASK = 0xff0, CLASS_TEXT = 1, CLASS_NUMBER = 2;
  static final int TEXT_PASSWORD = 0x80, TEXT_VISIBLE_PASSWORD = 0x90, TEXT_WEB_PASSWORD = 0xe0, NUMBER_PASSWORD = 0x10;
  static final int TEXT_EMAIL = 0x20, TEXT_WEB_EMAIL = 0xd0;

  public static final class Rejected extends Exception {
    public Rejected(String reason) { super(reason, null, false, false); }
  }

  /** Framework view node reduced to the fields this policy reads. {@code id} is opaque. */
  public static final class Node {
    public Object id;
    public String webDomain, webScheme, htmlType, htmlAutocomplete, topOrigin, fieldOrigin;
    public List<String> hints = Collections.emptyList();
    public int inputType;
    public boolean text, visible = true, focused;
    /** Only populated for save requests. */
    public String value;
    public final List<Node> children = new ArrayList<>();
    public Node add(Node child) { children.add(child); return this; }
  }

  public interface BrowserTrust { boolean trusted(String packageName); }

  public enum TargetKind { LOGIN, CARD }

  /** Admitted autofill target. Exactly one of {@code webOrigin} or {@code appPackage} is set. */
  public static final class Target {
    public final TargetKind kind;
    public final String webOrigin, appPackage;
    public final Object usernameId, passwordId;
    public final String username, password;
    public final Object cardNumberId, cardholderNameId, expiryId, expiryMonthId, expiryYearId, cvvId;
    public final Object postalCodeId, streetAddressId, addressLocalityId, addressRegionId, addressCountryId;

    Target(String webOrigin, String appPackage, Object usernameId, Object passwordId, String username, String password) {
      this(TargetKind.LOGIN, webOrigin, appPackage, usernameId, passwordId, username, password,
        null, null, null, null, null, null, null, null, null, null, null);
    }

    Target(TargetKind kind, String webOrigin, String appPackage, Object usernameId, Object passwordId, String username, String password,
        Object cardNumberId, Object cardholderNameId, Object expiryId, Object expiryMonthId, Object expiryYearId, Object cvvId,
        Object postalCodeId, Object streetAddressId, Object addressLocalityId, Object addressRegionId, Object addressCountryId) {
      this.kind = kind;
      this.webOrigin = webOrigin; this.appPackage = appPackage;
      this.usernameId = usernameId; this.passwordId = passwordId;
      this.username = username; this.password = password;
      this.cardNumberId = cardNumberId; this.cardholderNameId = cardholderNameId;
      this.expiryId = expiryId; this.expiryMonthId = expiryMonthId; this.expiryYearId = expiryYearId; this.cvvId = cvvId;
      this.postalCodeId = postalCodeId; this.streetAddressId = streetAddressId;
      this.addressLocalityId = addressLocalityId; this.addressRegionId = addressRegionId; this.addressCountryId = addressCountryId;
    }

    public boolean web() { return webOrigin != null; }
    public boolean isCard() { return kind == TargetKind.CARD; }
    /** Display identity: the origin or the package name. Not a secret. */
    public String subject() { return web() ? webOrigin : appPackage; }
    /** Copy without captured values, for holding a fill offer. */
    public Target withoutValues() {
      return new Target(kind, webOrigin, appPackage, usernameId, passwordId, null, null,
        cardNumberId, cardholderNameId, expiryId, expiryMonthId, expiryYearId, cvvId,
        postalCodeId, streetAddressId, addressLocalityId, addressRegionId, addressCountryId);
    }
    /** All non-null autofill field ids targeted by this offer, in deterministic order. */
    public List<Object> autofillIds() {
      List<Object> ids = new ArrayList<>();
      for (Object id : new Object[]{passwordId, usernameId, cardNumberId, cardholderNameId, expiryId, expiryMonthId, expiryYearId, cvvId,
          postalCodeId, streetAddressId, addressLocalityId, addressRegionId, addressCountryId}) {
        if (id != null && !ids.contains(id)) ids.add(id);
      }
      return ids;
    }
  }

  private static final class Field {
    final Node node; final String domain, scheme;
    Field(Node node, String domain, String scheme) { this.node = node; this.domain = domain; this.scheme = scheme; }
  }

  public static Target evaluate(String packageName, String hostPackage, boolean hostIsBrowser, Node root, BrowserTrust trust, boolean forSave) throws Rejected {
    return evaluate(packageName, hostPackage, hostIsBrowser, root, trust, forSave, false);
  }

  public static Target evaluate(String packageName, String hostPackage, boolean hostIsBrowser, Node root, BrowserTrust trust, boolean forSave, boolean autofillCards) throws Rejected {
    if (packageName == null || packageName.isEmpty() || root == null || trust == null) throw new Rejected("Missing request identity");
    List<Field> fields = new ArrayList<>();
    Set<String> domains = new LinkedHashSet<>(), schemes = new LinkedHashSet<>(), topOrigins = new LinkedHashSet<>();
    int[] count = {0};
    walk(root, null, null, 0, count, fields, domains, schemes, topOrigins);

    // spec/os/android/passwords/autofill.md, "A form with a card box is never a sign-in"
    boolean cardBox = false;
    List<Field> passwords = new ArrayList<>(), others = new ArrayList<>(), boxes = new ArrayList<>();
    for (Field field : fields) {
      if (isCardBox(field.node)) cardBox = true;
      if (!field.node.text || field.node.id == null) continue;
      if (!forSave && !field.node.visible) continue;
      boxes.add(field);
      if (isPassword(field.node)) passwords.add(field); else others.add(field);
    }
    if (cardBox && !forSave && autofillCards) {
      Target card = evaluateCardFields(packageName, hostPackage, hostIsBrowser, trust, boxes, domains, schemes, topOrigins);
      if (card != null) return card;
    }
    if (passwords.isEmpty()) throw new Rejected("No password field");
    if (cardBox) throw new Rejected("Card form");
    if (!forSave && passwords.size() != 1) throw new Rejected("Ambiguous password fields");
    if (forSave && passwords.size() > 2) throw new Rejected("Ambiguous password fields");
    Field password = passwords.get(0);
    Field username = username(others, password, fields);

    List<Field> login = new ArrayList<>(passwords);
    if (username != null) login.add(username);
    String webOrigin = admitOrigin(packageName, hostPackage, hostIsBrowser, trust, domains, schemes, topOrigins, login);

    String capturedPassword = null, capturedUsername = null;
    if (forSave) {
      for (Field field : fields) if (PaymentCardNumber.valid(field.node.value)) throw new Rejected("Card number entered");
      for (Field field : passwords) {
        String value = field.node.value;
        if (value == null || value.isEmpty()) continue;
        if (capturedPassword != null && !capturedPassword.equals(value)) throw new Rejected("Different passwords entered");
        capturedPassword = value;
      }
      if (capturedPassword == null) throw new Rejected("No password entered");
      capturedUsername = username == null || username.node.value == null ? "" : username.node.value;
    }
    return new Target(webOrigin, webOrigin == null ? packageName : null, username == null ? null : username.node.id, password.node.id, capturedUsername, capturedPassword);
  }

  private static String admitOrigin(String packageName, String hostPackage, boolean hostIsBrowser, BrowserTrust trust,
      Set<String> domains, Set<String> schemes, Set<String> topOrigins, List<Field> formFields) throws Rejected {
    if (!domains.isEmpty()) {
      boolean hostRequest = packageName.equals(hostPackage);
      if (hostRequest ? !hostIsBrowser : !trust.trusted(packageName)) throw new Rejected("Untrusted browser");
      if (domains.size() != 1) throw new Rejected("Cross-origin frame");
      if (schemes.size() != 1 || !schemes.contains("https")) throw new Rejected("Insecure origin");
      for (Field field : formFields) if (field.domain == null) throw new Rejected("Mixed native and web fields");
      String webOrigin;
      try { webOrigin = PasswordFacets.webDomain("https", domains.iterator().next()); }
      catch (Exception invalid) { throw new Rejected("Unsupported web origin"); }
      if (hostRequest) {
        if (topOrigins.size() != 1) throw new Rejected("Top-level origin unavailable");
        String top;
        try { top = PasswordFacets.web(topOrigins.iterator().next()); } catch (Exception invalid) { throw new Rejected("Top-level origin unavailable"); }
        // Android reports a field's web domain without its port; the host's committed top-level
        // origin carries it. Same host: the exact origin is the top-level one (port included).
        if (!host(top).equals(host(webOrigin))) throw new Rejected("Cross-origin frame");
        webOrigin = top;
      }
      // A form-level domain is not a field origin. Chromium can flatten iframe
      // inputs into the top-level form, and Android drops the URL's port.
      // Require the existing native per-field origin contract; never infer it
      // from the form or the host's top-level extra.
      for (Field field : formFields) {
        String exact;
        try { exact = PasswordFacets.web(field.node.fieldOrigin); }
        catch (Exception unavailable) { throw new Rejected("Field origin unavailable"); }
        if (!webOrigin.equals(exact)) throw new Rejected("Cross-origin frame");
      }
      return webOrigin;
    }
    if (!topOrigins.isEmpty()) throw new Rejected("Top-level origin without web fields");
    if (packageName.equals(hostPackage)) throw new Rejected("Host interface is never filled");
    return null;
  }

  private static Target evaluateCardFields(String packageName, String hostPackage, boolean hostIsBrowser, BrowserTrust trust,
      List<Field> candidates, Set<String> domains, Set<String> schemes, Set<String> topOrigins) throws Rejected {
    List<Field> cardNumbers = new ArrayList<>();
    for (Field field : candidates) if (isCardNumber(field.node)) cardNumbers.add(field);
    if (cardNumbers.isEmpty()) return null;
    if (cardNumbers.size() != 1) throw new Rejected("Ambiguous card fields");
    Field cardNumber = cardNumbers.get(0);
    Field holder = null, exp = null, expMonth = null, expYear = null, cvv = null;
    Field zip = null, street = null, locality = null, region = null, country = null;
    for (Field field : candidates) {
      if (field == cardNumber || !Objects.equals(field.domain, cardNumber.domain)) continue;
      if (holder == null && isCardholderName(field.node)) holder = field;
      else if (exp == null && isCardExpiry(field.node)) exp = field;
      else if (expMonth == null && isCardExpiryMonth(field.node)) expMonth = field;
      else if (expYear == null && isCardExpiryYear(field.node)) expYear = field;
      else if (cvv == null && isCardCvv(field.node)) cvv = field;
      else if (zip == null && isPostalCode(field.node)) zip = field;
      else if (street == null && isStreetAddress(field.node)) street = field;
      else if (locality == null && isAddressLocality(field.node)) locality = field;
      else if (region == null && isAddressRegion(field.node)) region = field;
      else if (country == null && isAddressCountry(field.node)) country = field;
    }
    List<Field> formFields = new ArrayList<>();
    formFields.add(cardNumber);
    for (Field optional : new Field[]{holder, exp, expMonth, expYear, cvv, zip, street, locality, region, country}) {
      if (optional != null) formFields.add(optional);
    }
    String webOrigin = admitOrigin(packageName, hostPackage, hostIsBrowser, trust, domains, schemes, topOrigins, formFields);
    return new Target(TargetKind.CARD, webOrigin, webOrigin == null ? packageName : null,
      null, null, null, null,
      cardNumber.node.id,
      holder == null ? null : holder.node.id,
      exp == null ? null : exp.node.id,
      expMonth == null ? null : expMonth.node.id,
      expYear == null ? null : expYear.node.id,
      cvv == null ? null : cvv.node.id,
      zip == null ? null : zip.node.id,
      street == null ? null : street.node.id,
      locality == null ? null : locality.node.id,
      region == null ? null : region.node.id,
      country == null ? null : country.node.id);
  }

  private static String host(String origin) {
    int start = "https://".length(), port = origin.indexOf(':', start);
    return port < 0 ? origin.substring(start) : origin.substring(start, port);
  }

  private static void walk(Node node, String domain, String scheme, int depth, int[] count, List<Field> fields,
      Set<String> domains, Set<String> schemes, Set<String> topOrigins) throws Rejected {
    if (depth > MAX_DEPTH || ++count[0] > MAX_NODES) throw new Rejected("Form exceeds bounds");
    if (node.webDomain != null && !node.webDomain.isEmpty()) {
      domain = node.webDomain.toLowerCase(Locale.ROOT);
      scheme = node.webScheme == null ? "" : node.webScheme.toLowerCase(Locale.ROOT);
      domains.add(domain); schemes.add(scheme);
    }
    if (node.topOrigin != null) topOrigins.add(node.topOrigin);
    fields.add(new Field(node, domain, scheme));
    for (Node child : node.children) walk(child, domain, scheme, depth + 1, count, fields, domains, schemes, topOrigins);
  }

  static boolean isPassword(Node node) {
    for (String hint : node.hints) {
      String value = hint == null ? "" : hint.toLowerCase(Locale.ROOT);
      if (value.equals("password") || value.equals("current-password") || value.equals("new-password")) return true;
    }
    if ("password".equalsIgnoreCase(node.htmlType)) return true;
    int type = node.inputType, variation = type & VARIATION_MASK;
    if ((type & CLASS_MASK) == CLASS_TEXT && (variation == TEXT_PASSWORD || variation == TEXT_VISIBLE_PASSWORD || variation == TEXT_WEB_PASSWORD)) return true;
    return (type & CLASS_MASK) == CLASS_NUMBER && variation == NUMBER_PASSWORD;
  }

  static boolean isUsername(Node node) {
    for (String hint : node.hints) {
      String value = hint == null ? "" : hint.toLowerCase(Locale.ROOT);
      if (value.equals("username") || value.equals("emailaddress") || value.equals("email")) return true;
    }
    String auto = node.htmlAutocomplete == null ? "" : node.htmlAutocomplete.toLowerCase(Locale.ROOT);
    for (String token : auto.split("\\s+")) if (token.equals("username") || token.equals("email")) return true;
    if ("email".equalsIgnoreCase(node.htmlType)) return true;
    int type = node.inputType, variation = type & VARIATION_MASK;
    return (type & CLASS_MASK) == CLASS_TEXT && (variation == TEXT_EMAIL || variation == TEXT_WEB_EMAIL);
  }

  private static boolean hasSignal(Node node, String... tokens) {
    for (String hint : node.hints) {
      if (hint == null) continue;
      String value = hint.trim().toLowerCase(Locale.ROOT);
      for (String token : tokens) if (value.equals(token)) return true;
    }
    if (node.htmlAutocomplete != null && !node.htmlAutocomplete.isEmpty()) {
      for (String part : node.htmlAutocomplete.toLowerCase(Locale.ROOT).split("\\s+")) {
        for (String token : tokens) if (part.equals(token)) return true;
      }
    }
    return false;
  }

  static boolean isCardBox(Node node) {
    for (String hint : node.hints) if (hint != null && marksCard(hint.trim())) return true;
    if (node.htmlAutocomplete != null)
      for (String token : node.htmlAutocomplete.split("\\s+")) if (marksCard(token)) return true;
    return false;
  }

  private static boolean marksCard(String token) {
    String value = token.toLowerCase(Locale.ROOT);
    return value.startsWith("cc-") || value.startsWith("creditcard") || value.startsWith("credit-card-");
  }

  static boolean isCardNumber(Node node) {
    return hasSignal(node, "cc-number", "creditcardnumber", "credit-card-number");
  }

  static boolean isCardholderName(Node node) {
    return hasSignal(node, "cc-name", "creditcardname", "credit-card-name");
  }

  static boolean isCardExpiry(Node node) {
    return hasSignal(node, "cc-exp", "creditcardexpirationdate", "credit-card-exp");
  }

  static boolean isCardExpiryMonth(Node node) {
    return hasSignal(node, "cc-exp-month", "creditcardexpirationmonth", "credit-card-exp-month");
  }

  static boolean isCardExpiryYear(Node node) {
    return hasSignal(node, "cc-exp-year", "creditcardexpirationyear", "credit-card-exp-year");
  }

  static boolean isCardCvv(Node node) {
    return hasSignal(node, "cc-csc", "creditcardsecuritycode", "credit-card-csc");
  }

  static boolean isPostalCode(Node node) {
    return hasSignal(node, "postal-code", "postalcode");
  }

  static boolean isStreetAddress(Node node) {
    return hasSignal(node, "street-address", "address-line1", "postaladdress", "streetaddress");
  }

  static boolean isAddressLocality(Node node) {
    return hasSignal(node, "address-level2", "addresslocality");
  }

  static boolean isAddressRegion(Node node) {
    return hasSignal(node, "address-level1", "addressregion");
  }

  static boolean isAddressCountry(Node node) {
    return hasSignal(node, "country", "country-name", "addresscountry");
  }

  /** Explicit username hint first; otherwise the nearest text field before the password. */
  private static Field username(List<Field> others, Field password, List<Field> traversal) {
    for (Field field : others) if (Objects.equals(field.domain, password.domain) && isUsername(field.node)) return field;
    Field previous = null;
    for (Field field : traversal) {
      if (field == password) return previous;
      if (others.contains(field) && Objects.equals(field.domain, password.domain)) previous = field;
    }
    return null;
  }
}
