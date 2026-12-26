package ai.eliza.plugins.notifications;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import org.json.JSONObject;
import org.junit.Test;

public class NativeNotificationProjectorExplicitNullTest {
    @Test public void explicitNullOptionalFieldsAreMissing() throws Exception {
        JSONObject item = new JSONObject("{\"deepLink\":null,\"groupKey\":null,\"source\":null}");
        assertEquals("", NativeNotificationProjector.field(item, "deepLink", ""));
        assertEquals("", NativeNotificationProjector.field(item, "groupKey", ""));
        assertNull(NativeNotificationProjector.field(item, "source", null));
        assertEquals("", NativeNotificationProjector.field(new JSONObject("{}"), "deepLink", ""));
        assertNull(NativeNotificationProjector.field(new JSONObject("{}"), "source", null));
        JSONObject real = new JSONObject("{\"deepLink\":\"eliza://chat/1\",\"source\":\"reminder\"}");
        assertEquals("eliza://chat/1", NativeNotificationProjector.field(real, "deepLink", ""));
        assertEquals("reminder", NativeNotificationProjector.field(real, "source", null));
    }
}
