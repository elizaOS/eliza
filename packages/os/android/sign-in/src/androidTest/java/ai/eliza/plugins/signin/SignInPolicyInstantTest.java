package ai.eliza.plugins.signin;

public final class SignInPolicyInstantTest {
  private static int assertions;

  private static void check(boolean value) {
    assertions++;
    if (!value) throw new AssertionError();
  }

  public static void main(String[] args) {
    // Ordinary instants still parse to epoch milliseconds.
    check(SignInPolicy.instant("1970-01-01T00:00:00Z") == 0);
    check(SignInPolicy.instant("1970-01-01T00:00:01.500Z") == 1500);
    check(SignInPolicy.instant(1234) == 1234);
    // Malformed input degrades to the 0 sentinel.
    check(SignInPolicy.instant("not-a-date") == 0);
    check(SignInPolicy.instant(null) == 0);
    // A parseable instant whose epoch milliseconds overflow a long must
    // degrade to the same sentinel, not throw ArithmeticException.
    check(SignInPolicy.instant("+999999999-01-01T00:00:00Z") == 0);
    check(SignInPolicy.instant("-999999999-01-01T00:00:00Z") == 0);
    // The expiry helpers therefore fall back instead of crashing.
    check(SignInPolicy.codeExpiresAt("+999999999-01-01T00:00:00Z", 1000) > 1000);
    check(SignInPolicy.challengeExpiresAt("+999999999-01-01T00:00:00Z", 1000) == 0);
    System.out.println("SignInPolicyInstantTest: " + assertions + " assertions passed");
  }
}
