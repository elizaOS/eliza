package ai.eliza.plugins.signin;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

public class CodeSignInTest {
    private static CodeSignIn.Checked checked(String challengeId) throws Exception {
        long now = 1_700_000_000_000L;
        JSONObject body = new JSONObject("{\"status\":\"mfa_required\",\"methods\":[\"totp\"]}")
            .put("expiresAt", now + 60_000);
        if (challengeId != null) body.put("challengeId", challengeId.equals("null-json") ? JSONObject.NULL : challengeId);
        return CodeSignIn.checked(new CodeSignIn.Answer(200, body, null), now);
    }

    @Test public void anExplicitNullChallengeIdAsksForNoFactor() throws Exception {
        assertTrue(checked("null-json") instanceof CodeSignIn.Checked.NotChecked);
        assertTrue(checked(null) instanceof CodeSignIn.Checked.NotChecked);
        CodeSignIn.Checked asked = checked("ch-1");
        assertTrue(asked instanceof CodeSignIn.Checked.FactorAsked);
        assertEquals("ch-1", ((CodeSignIn.Checked.FactorAsked) asked).challengeId());
    }
}
