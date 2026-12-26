package ai.eliza.plugins.passwords;

import static org.junit.Assert.assertEquals;

import org.json.JSONObject;
import org.junit.Test;

public class CardFillExplicitNullTest {
    @Test public void explicitNullOptionalFieldsAreMissing() throws Exception {
        JSONObject record = new JSONObject("{\"cardholderName\":null,\"cvv\":null,\"billingZip\":null,"
            + "\"billingAddress\":null,\"billingCity\":null,\"billingRegion\":null,\"billingCountry\":null}");
        for (String key : new String[]{"cardholderName", "cvv", "billingZip", "billingAddress",
                "billingCity", "billingRegion", "billingCountry"})
            assertEquals("", CardFill.field(record, key));
        assertEquals("", CardFill.field(new JSONObject("{}"), "cardholderName"));
        assertEquals("Ada", CardFill.field(new JSONObject("{\"cardholderName\":\"Ada\"}"), "cardholderName"));
    }
}
