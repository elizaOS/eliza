package ai.eliza.plugins.agent.updater.policy;

/** Discovery cadence validation: the jitter must stay under half the interval,
 * including at magnitudes where doubling the jitter would overflow a long. */
public final class OtaPolicyTest {
  private static int assertions;
  private static void check(boolean value) { assertions++; if (!value) throw new AssertionError(); }
  private static void accepts(long intervalMillis, long jitterMillis) {
    OtaPolicy policy = new OtaPolicy.Builder().discovery(intervalMillis, jitterMillis).build();
    check(policy.discoveryIntervalMillis == intervalMillis && policy.discoveryJitterMillis == jitterMillis);
  }
  private static void rejects(long intervalMillis, long jitterMillis) {
    try { new OtaPolicy.Builder().discovery(intervalMillis, jitterMillis).build(); throw new AssertionError("Expected rejection"); }
    catch (IllegalArgumentException expected) { assertions++; check("discovery cadence".equals(expected.getMessage())); }
  }
  public static void main(String[] args) {
    accepts(6 * OtaPolicy.HOUR, 15 * OtaPolicy.MINUTE);
    accepts(100, 49); rejects(100, 50);
    accepts(101, 50); rejects(101, 51);
    accepts(1, 0); rejects(1, 1);
    rejects(0, 0); rejects(100, -1);
    // 2*jitter overflows for these; the cadence rule must still reject them.
    rejects(Long.MAX_VALUE, Long.MAX_VALUE);
    rejects(Long.MAX_VALUE, Long.MAX_VALUE / 2 + 1);
    // The largest jitter that genuinely fits under half the largest interval.
    accepts(Long.MAX_VALUE, (Long.MAX_VALUE - 1) / 2);
    System.out.println("OtaPolicyTest: " + assertions + " assertions passed");
  }
}
