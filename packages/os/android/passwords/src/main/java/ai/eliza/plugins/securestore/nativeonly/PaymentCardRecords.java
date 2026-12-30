package ai.eliza.plugins.securestore.nativeonly;

import java.io.IOException;
import java.time.YearMonth;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Pure-Java payment card validation, Luhn checking, brand detection, metadata summary projection,
 * and record mutation. Zero Android framework dependencies so every security invariant runs on a
 * plain JVM.
 */
public final class PaymentCardRecords {
  private PaymentCardRecords() {}

  public static final int MAX_ENTRIES = 200;
  public static final int MAX_LABEL = 200, MAX_CARDHOLDER = 200, MAX_ZIP = 32;
  public static final int MAX_ADDRESS = 512, MAX_CITY = 128, MAX_REGION = 128, MAX_COUNTRY = 64;
  public static final int MAX_NOTES = 4096, MAX_EXTRA_ITEMS = 32, MAX_EXTRA_ITEM_LEN = 1024;
  public static final int MIN_PAN_DIGITS = PaymentCardNumber.MIN_DIGITS, MAX_PAN_DIGITS = PaymentCardNumber.MAX_DIGITS;
  public static final int MIN_YEAR = 2000, MAX_YEAR = 2199;
  public static final int MAX_BINDINGS = 20;

  public static final class CardInput {
    public final String label;
    public final String cardNumber;
    public final String cardholderName;
    public final int expiryMonth;
    public final int expiryYear;
    public final String billingZip;
    public final String cvv;
    public final String pin;
    public final String billingAddress;
    public final String billingCity;
    public final String billingRegion;
    public final String billingCountry;
    public final String notes;
    public final List<String> recoveryCodes;
    public final List<String> apiKeys;
    public final List<String> bindings;

    public CardInput(String label, String cardNumber, String cardholderName, int expiryMonth, int expiryYear,
        String billingZip, String cvv, String pin, String billingAddress, String billingCity,
        String billingRegion, String billingCountry, String notes, List<String> recoveryCodes,
        List<String> apiKeys, List<String> bindings) {
      this.label = label;
      this.cardNumber = cardNumber;
      this.cardholderName = cardholderName;
      this.expiryMonth = expiryMonth;
      this.expiryYear = expiryYear;
      this.billingZip = billingZip;
      this.cvv = cvv;
      this.pin = pin;
      this.billingAddress = billingAddress;
      this.billingCity = billingCity;
      this.billingRegion = billingRegion;
      this.billingCountry = billingCountry;
      this.notes = notes;
      this.recoveryCodes = recoveryCodes;
      this.apiKeys = apiKeys;
      this.bindings = bindings;
    }

    public static CardInput basic(String label, String cardNumber, String cardholderName,
        int expiryMonth, int expiryYear, String billingZip) {
      return new CardInput(label, cardNumber, cardholderName, expiryMonth, expiryYear, billingZip,
        null, null, null, null, null, null, null, null, null, null);
    }
  }

  /** Strips spaces and dashes and validates length (12-19 digits) and Luhn check digit. */
  public static String normalizeAndValidatePan(String input) throws IOException {
    String pan = PaymentCardNumber.digitsOf(input);
    if (!PaymentCardNumber.passesLuhn(pan)) throw new IOException("Enter a valid card number");
    return pan;
  }

  /** Standard Luhn mod-10 checksum over an ASCII digit string. */
  public static boolean isValidLuhn(String digits) {
    return PaymentCardNumber.passesLuhn(digits);
  }

  /** Detects card network brand from a normalized digits-only PAN. */
  public static String detectBrand(String digits) {
    if (digits == null || digits.length() < 4) return "other";
    if (digits.startsWith("4")) return "visa";
    int prefix2 = Integer.parseInt(digits.substring(0, 2));
    int prefix4 = Integer.parseInt(digits.substring(0, 4));
    if (prefix2 == 34 || prefix2 == 37) return "amex";
    if ((prefix2 >= 51 && prefix2 <= 55) || (prefix4 >= 2221 && prefix4 <= 2720)) return "mastercard";
    if (prefix4 == 6011 || prefix2 == 65 || (prefix4 >= 6440 && prefix4 <= 6499)) return "discover";
    if (digits.length() >= 6) {
      int prefix6 = Integer.parseInt(digits.substring(0, 6));
      if (prefix6 >= 622126 && prefix6 <= 622925) return "discover";
    }
    if (prefix4 >= 3528 && prefix4 <= 3589) return "jcb";
    if ((prefix4 >= 3000 && prefix4 <= 3059) || prefix2 == 36 || prefix2 == 38 || prefix2 == 39) return "diners";
    if (prefix2 == 62) return "unionpay";
    return "other";
  }

  public static int normalizeExpiryYear(int year) throws IOException {
    int normalized = (year >= 0 && year < 100) ? 2000 + year : year;
    if (normalized < MIN_YEAR || normalized > MAX_YEAR) throw new IOException("Enter a valid expiry date");
    return normalized;
  }

  public static int validateExpiryMonth(int month) throws IOException {
    if (month < 1 || month > 12) throw new IOException("Enter a valid expiry date");
    return month;
  }

  /**
   * Builds a strictly allowlisted metadata-only summary for a stored card record.
   * Never exposes {@code cardNumber}, {@code cvv}, {@code pin}, {@code notes},
   * {@code recoveryCodes}, {@code apiKeys}, or street address fields.
   */
  public static JSONObject summaryOf(JSONObject record) throws JSONException {
    return new JSONObject()
      .put("id", record.getString("id"))
      .put("label", record.getString("label"))
      .put("brand", record.optString("brand", "other"))
      .put("last4", record.getString("last4"))
      .put("cardholderName", record.optString("cardholderName", ""))
      .put("expiryMonth", record.getInt("expiryMonth"))
      .put("expiryYear", record.getInt("expiryYear"))
      .put("billingZip", record.optString("billingZip", ""))
      .put("updatedAt", record.optLong("updatedAt", 0))
      .put("revision", record.optLong("revision", 0));
  }

  // spec/os/android/passwords/vault.md, "An edited card keeps the billing address left in the editor, and an expired card is kept and marked"
  public static JSONObject editableOf(JSONObject record) throws JSONException {
    JSONObject editable = summaryOf(record);
    for (String part : new String[]{"billingAddress", "billingCity", "billingRegion", "billingCountry"})
      editable.put(part, record.optString(part, ""));
    return editable;
  }

  public static boolean expired(int expiryMonth, int expiryYear, YearMonth today) {
    return YearMonth.of(expiryYear, expiryMonth).isBefore(today);
  }

  // spec/os/android/passwords/vault.md, "A card security code is kept, asked for and filled only when the host opts in"
  public static boolean dropSecurityCodes(JSONArray records) throws JSONException {
    boolean dropped = false;
    for (int i = 0; i < records.length(); i++)
      for (String name : new String[]{"cvv", "cvc"}) dropped |= records.getJSONObject(i).remove(name) != null;
    return dropped;
  }

  /** Optional facet bindings on a card; empty list means unrestricted after user confirmation. */
  public static List<String> bindings(JSONObject record) throws JSONException {
    List<String> facets = new ArrayList<>();
    JSONArray stored = record.optJSONArray("bindings");
    if (stored != null) for (int i = 0; i < stored.length(); i++) facets.add(stored.getString(i));
    return facets;
  }

  /** Pure-Java record mutation for tests and persistent writes. */
  public static String putCardRecord(JSONArray records, String id, CardInput input, long now) throws Exception {
    if (input == null) throw new IOException("Enter a name");
    String name = input.label == null ? "" : stripped(input.label);
    if (name.isEmpty() || name.length() > MAX_LABEL) throw new IOException("Enter a name");
    String holder = input.cardholderName == null ? "" : stripped(input.cardholderName);
    if (holder.length() > MAX_CARDHOLDER) throw new IOException("Enter a shorter cardholder name");
    int month = validateExpiryMonth(input.expiryMonth);
    int year = normalizeExpiryYear(input.expiryYear);
    String zip = input.billingZip == null ? "" : stripped(input.billingZip);
    if (zip.length() > MAX_ZIP) throw new IOException("Enter a shorter billing ZIP");
    String cvv = input.cvv == null ? null : stripped(input.cvv);
    if (cvv != null && !cvv.isEmpty() && !cvv.matches("\\d{3,4}")) throw new IOException("Enter a valid security code");
    String pin = input.pin == null ? null : stripped(input.pin);
    if (pin != null && !pin.isEmpty() && !pin.matches("\\d{4,12}")) throw new IOException("Enter a valid PIN");
    String address = optionalTrimmed(input.billingAddress, MAX_ADDRESS, "Invalid billing address");
    String city = optionalTrimmed(input.billingCity, MAX_CITY, "Invalid billing address");
    String region = optionalTrimmed(input.billingRegion, MAX_REGION, "Invalid billing address");
    String country = optionalTrimmed(input.billingCountry, MAX_COUNTRY, "Invalid billing address");
    String notes = optionalTrimmed(input.notes, MAX_NOTES, "Notes too long");

    int found = -1;
    if (id != null) for (int i = 0; i < records.length(); i++) if (records.getJSONObject(i).getString("id").equals(id)) found = i;
    if (id != null && found < 0) throw new IOException("Card no longer exists");
    JSONObject previous = found >= 0 ? records.getJSONObject(found) : null;

    String pan;
    if (input.cardNumber != null && !stripped(input.cardNumber).isEmpty()) {
      pan = normalizeAndValidatePan(input.cardNumber);
    } else if (previous != null) {
      pan = previous.getString("cardNumber");
    } else {
      throw new IOException("Enter a valid card number");
    }
    if (id == null) {
      if (records.length() >= MAX_ENTRIES) throw new IOException("Card vault is full");
      id = UUID.randomUUID().toString();
    }

    String brand = detectBrand(pan);
    String last4 = pan.substring(pan.length() - 4);
    String finalCvv = cvv != null ? cvv : (previous != null ? previous.optString("cvv", "") : "");
    String finalPin = pin != null ? pin : (previous != null ? previous.optString("pin", "") : "");
    String finalAddress = input.billingAddress != null ? address : (previous != null ? previous.optString("billingAddress", "") : "");
    String finalCity = input.billingCity != null ? city : (previous != null ? previous.optString("billingCity", "") : "");
    String finalRegion = input.billingRegion != null ? region : (previous != null ? previous.optString("billingRegion", "") : "");
    String finalCountry = input.billingCountry != null ? country : (previous != null ? previous.optString("billingCountry", "") : "");
    String finalNotes = input.notes != null ? notes : (previous != null ? previous.optString("notes", "") : "");

    JSONArray recovery = input.recoveryCodes != null
      ? boundedList(input.recoveryCodes) : (previous != null && previous.has("recoveryCodes") ? previous.getJSONArray("recoveryCodes") : new JSONArray());
    JSONArray apiKeys = input.apiKeys != null
      ? boundedList(input.apiKeys) : (previous != null && previous.has("apiKeys") ? previous.getJSONArray("apiKeys") : new JSONArray());
    JSONArray normalizedBindings = new JSONArray();
    if (input.bindings != null) {
      if (input.bindings.size() > MAX_BINDINGS) throw new IOException("Invalid binding");
      LinkedHashSet<String> unique = new LinkedHashSet<>();
      for (String facet : input.bindings) unique.add(PasswordFacets.normalize(facet));
      for (String facet : unique) normalizedBindings.put(facet);
    } else if (previous != null && previous.has("bindings")) {
      normalizedBindings = previous.getJSONArray("bindings");
    }

    JSONObject value = new JSONObject()
      .put("id", id)
      .put("label", name)
      .put("cardNumber", pan)
      .put("brand", brand)
      .put("last4", last4)
      .put("cardholderName", holder)
      .put("expiryMonth", month)
      .put("expiryYear", year)
      .put("billingZip", zip)
      .put("cvv", finalCvv)
      .put("pin", finalPin)
      .put("billingAddress", finalAddress)
      .put("billingCity", finalCity)
      .put("billingRegion", finalRegion)
      .put("billingCountry", finalCountry)
      .put("notes", finalNotes)
      .put("recoveryCodes", recovery)
      .put("apiKeys", apiKeys)
      .put("bindings", normalizedBindings)
      .put("updatedAt", now)
      .put("createdAt", previous == null ? now : previous.optLong("createdAt", previous.optLong("updatedAt", now)))
      .put("revision", previous == null ? 1 : previous.optLong("revision", 0) + 1);
    if (found >= 0) records.put(found, value); else records.put(value);
    return id;
  }

  /** Like {@code trim()}, plus unicode space separators (NBSP, em/narrow spaces) it leaves behind. */
  private static String stripped(String value) {
    return value.replaceAll("^[\\p{Z}\\s\\p{Cc}]+|[\\p{Z}\\s\\p{Cc}]+$", "");
  }

  private static String optionalTrimmed(String value, int max, String message) throws IOException {
    if (value == null) return "";
    String trimmed = stripped(value);
    if (trimmed.length() > max) throw new IOException(message);
    return trimmed;
  }

  private static JSONArray boundedList(List<String> items) throws IOException {
    if (items.size() > MAX_EXTRA_ITEMS) throw new IOException("Too many entries");
    JSONArray out = new JSONArray();
    for (String item : items) {
      if (item == null) continue;
      String trimmed = stripped(item);
      if (trimmed.isEmpty()) continue;
      if (trimmed.length() > MAX_EXTRA_ITEM_LEN) throw new IOException("Entry too long");
      out.put(trimmed);
    }
    return out;
  }
}
