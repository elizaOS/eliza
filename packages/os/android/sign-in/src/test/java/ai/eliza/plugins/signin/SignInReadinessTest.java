package ai.eliza.plugins.signin;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

public class SignInReadinessTest {
    @Test public void anExplicitNullServerClientIdIsNoServerClient() throws Exception {
        assertFalse(SignInReadiness.hasServerClientId(new JSONObject("{\"serverClientId\":null}")));
        assertFalse(SignInReadiness.hasServerClientId(new JSONObject("{}")));
        assertFalse(SignInReadiness.hasServerClientId(new JSONObject("{\"serverClientId\":\" \"}")));
        assertTrue(SignInReadiness.hasServerClientId(new JSONObject("{\"serverClientId\":\"abc\"}")));
    }
}
