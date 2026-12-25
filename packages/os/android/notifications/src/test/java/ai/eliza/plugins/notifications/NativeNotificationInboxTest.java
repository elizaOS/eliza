package ai.eliza.plugins.notifications;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.fail;

import org.json.JSONObject;
import org.junit.Test;

public class NativeNotificationInboxTest {
    private static JSONObject notice(String title, String body) throws Exception {
        return new JSONObject("{\"id\":\"123e4567-e89b-12d3-a456-426614174000\","
            + "\"nativeEpoch\":\"123e4567-e89b-12d3-a456-426614174001\",\"nativeSequence\":1,"
            + "\"title\":" + title + ",\"body\":" + body + ","
            + "\"category\":\"general\",\"priority\":\"normal\",\"createdAt\":1}");
    }

    @Test public void anExplicitNullTitleIsRejectedAndNullBodyIsEmpty() throws Exception {
        try {
            NativeNotificationInbox.checked(notice("null", "\"x\""));
            fail("explicit null title must not pass as the word null");
        } catch (IllegalArgumentException expected) {
            // rejected like an empty title
        }
        assertEquals("", NativeNotificationInbox.checked(notice("\"Hi\"", "null")).getString("body"));
        assertEquals("Yo", NativeNotificationInbox.checked(notice("\"Hi\"", "\"Yo\"")).getString("body"));
    }
}
