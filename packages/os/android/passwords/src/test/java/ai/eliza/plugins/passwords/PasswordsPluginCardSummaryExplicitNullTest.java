package ai.eliza.plugins.passwords;

import static org.junit.Assert.assertEquals;

import com.getcapacitor.JSObject;
import org.json.JSONObject;
import org.junit.Test;

public class PasswordsPluginCardSummaryExplicitNullTest {
    private static JSONObject card(String extra) throws Exception {
        return new JSONObject("{\"id\":\"c1\",\"label\":\"Card\",\"last4\":\"1005\","
            + "\"expiryMonth\":12,\"expiryYear\":2030" + extra + "}");
    }

    @Test public void explicitNullOptionalFieldsAreMissing() throws Exception {
        JSObject item = PasswordsPlugin.cardSummary(card(
            ",\"brand\":null,\"cardholderName\":null,\"billingZip\":null"));
        assertEquals("other", item.getString("brand"));
        assertEquals("", item.getString("cardholderName"));
        assertEquals("", item.getString("billingZip"));
    }

    @Test public void absentAndRealValuesAreUnchanged() throws Exception {
        assertEquals("other", PasswordsPlugin.cardSummary(card("")).getString("brand"));
        JSObject item = PasswordsPlugin.cardSummary(card(
            ",\"brand\":\"visa\",\"cardholderName\":\"Ada\",\"billingZip\":\"10001\""));
        assertEquals("visa", item.getString("brand"));
        assertEquals("Ada", item.getString("cardholderName"));
        assertEquals("10001", item.getString("billingZip"));
    }
}
