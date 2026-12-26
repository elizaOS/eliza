package ai.eliza.plugins.securestore.nativeonly;

import static org.junit.Assert.assertEquals;

import org.json.JSONObject;
import org.junit.Test;

public class PaymentCardRecordsExplicitNullTest {
    private static JSONObject record(String extra) throws Exception {
        return new JSONObject("{\"id\":\"c1\",\"label\":\"Card\",\"last4\":\"1005\","
            + "\"expiryMonth\":12,\"expiryYear\":2030" + extra + "}");
    }

    @Test public void explicitNullOptionalFieldsAreMissing() throws Exception {
        JSONObject summary = PaymentCardRecords.summaryOf(record(
            ",\"brand\":null,\"cardholderName\":null,\"billingZip\":null"));
        assertEquals("other", summary.getString("brand"));
        assertEquals("", summary.getString("cardholderName"));
        assertEquals("", summary.getString("billingZip"));
        JSONObject editable = PaymentCardRecords.editableOf(record(
            ",\"billingAddress\":null,\"billingCity\":null,\"billingRegion\":null,\"billingCountry\":null"));
        assertEquals("", editable.getString("billingAddress"));
        assertEquals("", editable.getString("billingCity"));
        assertEquals("", editable.getString("billingRegion"));
        assertEquals("", editable.getString("billingCountry"));
    }

    @Test public void absentAndRealValuesAreUnchanged() throws Exception {
        assertEquals("other", PaymentCardRecords.summaryOf(record("")).getString("brand"));
        JSONObject summary = PaymentCardRecords.summaryOf(record(
            ",\"brand\":\"amex\",\"cardholderName\":\"Ada\",\"billingZip\":\"10001\""));
        assertEquals("amex", summary.getString("brand"));
        assertEquals("Ada", summary.getString("cardholderName"));
        assertEquals("10001", summary.getString("billingZip"));
    }
}
