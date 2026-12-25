package ai.eliza.plugins.signin;

import static org.junit.Assert.assertEquals;

import org.json.JSONObject;
import org.junit.Test;

public class GoogleSignInFieldTest {
    @Test public void anExplicitNullChallengeFieldIsMissing() throws Exception {
        JSONObject body = new JSONObject("{\"challengeId\":null,\"nonce\":null,\"serverClientId\":null}");
        assertEquals("", GoogleSignIn.field(body, "challengeId"));
        assertEquals("", GoogleSignIn.field(body, "nonce"));
        assertEquals("", GoogleSignIn.field(body, "serverClientId"));
        assertEquals("", GoogleSignIn.field(new JSONObject("{}"), "challengeId"));
        assertEquals("ch-1", GoogleSignIn.field(new JSONObject("{\"challengeId\":\"ch-1\"}"), "challengeId"));
    }
}
