// spec/os/android/passwords/vault.md, "A card security code is kept, asked for and filled only when the host opts in"
package ai.eliza.plugins.passwords;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import org.json.JSONException;
import org.json.JSONObject;

final class CardFill {
  private CardFill() {}

  static List<Object> offeredIds(PasswordFormPolicy.Target request, boolean keepSecurityCode) {
    List<Object> ids = request.autofillIds();
    if (!keepSecurityCode) ids.remove(request.cvvId);
    return ids;
  }

  static Map<Object, String> values(JSONObject record, PasswordFormPolicy.Target request, boolean keepSecurityCode) throws JSONException {
    Map<Object, String> values = new LinkedHashMap<>();
    int month = record.getInt("expiryMonth"), year = record.getInt("expiryYear");
    put(values, request.cardNumberId, record.getString("cardNumber"));
    put(values, request.cardholderNameId, record.optString("cardholderName", ""));
    put(values, request.expiryId, String.format(Locale.ROOT, "%02d/%02d", month, year % 100));
    put(values, request.expiryMonthId, String.format(Locale.ROOT, "%02d", month));
    put(values, request.expiryYearId, String.valueOf(year));
    if (keepSecurityCode) put(values, request.cvvId, record.optString("cvv", ""));
    put(values, request.postalCodeId, record.optString("billingZip", ""));
    put(values, request.streetAddressId, record.optString("billingAddress", ""));
    put(values, request.addressLocalityId, record.optString("billingCity", ""));
    put(values, request.addressRegionId, record.optString("billingRegion", ""));
    put(values, request.addressCountryId, record.optString("billingCountry", ""));
    return values;
  }

  private static void put(Map<Object, String> values, Object fieldId, String value) {
    if (fieldId != null && !value.isEmpty()) values.put(fieldId, value);
  }
}
