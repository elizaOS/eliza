package ai.eliza.plugins.passwords;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import ai.eliza.plugins.securestore.nativeonly.KnownSecretRedactor;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONArray;
import org.junit.Test;

public class KnownSecretRedactorExplicitNullTest {
    @Test public void explicitNullSecretFieldsAreNotCollected() throws Exception {
        List<String> out = new ArrayList<>();
        KnownSecretRedactor.extractPasswordVaultSecrets(new JSONArray(
            "[{\"password\":null,\"totp\":null,\"otpSecret\":null,\"secret\":null,\"apiKey\":null,"
            + "\"notes\":null,\"recoveryCodes\":[null],\"apiKeys\":[null]}]"), out);
        assertTrue(out.isEmpty());
        KnownSecretRedactor.extractCardVaultSecrets(new JSONArray(
            "[{\"cardNumber\":null,\"pan\":null,\"cvv\":null,\"cvc\":null,\"pin\":null,\"notes\":null}]"), out);
        assertTrue(out.isEmpty());
    }

    @Test public void realSecretsAreStillCollected() throws Exception {
        List<String> out = new ArrayList<>();
        KnownSecretRedactor.extractPasswordVaultSecrets(new JSONArray(
            "[{\"password\":\"hunter2-secret\"}]"), out);
        assertEquals(List.of("hunter2-secret"), out);
    }
}
