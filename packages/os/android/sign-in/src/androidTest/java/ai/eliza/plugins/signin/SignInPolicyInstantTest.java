package ai.eliza.plugins.signin;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public final class SignInPolicyInstantTest {
  @Test public void ordinaryInstantsParseToEpochMilliseconds() {
    assertEquals(0, SignInPolicy.instant("1970-01-01T00:00:00Z"));
    assertEquals(1500, SignInPolicy.instant("1970-01-01T00:00:01.500Z"));
    assertEquals(1234, SignInPolicy.instant(1234));
  }

  @Test public void malformedAndOverflowingInstantsDegradeToTheSentinel() {
    assertEquals(0, SignInPolicy.instant("not-a-date"));
    assertEquals(0, SignInPolicy.instant(null));
    assertEquals(0, SignInPolicy.instant("+999999999-01-01T00:00:00Z"));
    assertEquals(0, SignInPolicy.instant("-999999999-01-01T00:00:00Z"));
    assertTrue(SignInPolicy.codeExpiresAt("+999999999-01-01T00:00:00Z", 1000) > 1000);
    assertEquals(0, SignInPolicy.challengeExpiresAt("+999999999-01-01T00:00:00Z", 1000));
  }
}
