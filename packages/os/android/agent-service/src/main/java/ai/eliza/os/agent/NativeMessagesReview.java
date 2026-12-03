// spec/agent/access/auth.md, "An approval of scheduled Messages names the launch, owner, device, and exact review"
package ai.eliza.os.agent;

import java.nio.charset.StandardCharsets;
import java.util.UUID;
import java.util.regex.Pattern;

record NativeMessagesReview(String deviceId, String enrollmentId, String triggerId,
    long revision, String conversationId, String digest, Decision decision, long grantExpiresAt, UUID id, long expiresAt) {
  private static final String PURPOSE = "eliza.native.scheduled-messages-review.v1";
  private static final long MAX_WIRE_INTEGER = 9_007_199_254_740_991L;
  private static final long FRESH_MILLIS = 30_000;
  private static final Pattern SCOPE = Pattern.compile("[A-Za-z0-9._:@-]{1,160}");
  private static final Pattern DIGEST = Pattern.compile("[0-9a-f]{64}");

  enum Decision {
    AUTHORIZE("authorize"), REVOKE("revoke");
    private final String wire;
    Decision(String wire) { this.wire = wire; }
  }

  NativeMessagesReview {
    if (!scopePart(deviceId) || !scopePart(enrollmentId) || !scopePart(triggerId) || !scopePart(conversationId) ||
        !positiveWireInteger(revision) || !positiveWireInteger(grantExpiresAt) ||
        !positiveWireInteger(expiresAt) || digest == null || !DIGEST.matcher(digest).matches() || decision == null ||
        id == null || id.version() != 4 || id.variant() != 2) {
      throw new IllegalArgumentException("Invalid native Messages review");
    }
  }

  static boolean eligible(long epoch, AgentCredentials.Account account, long ownerGeneration) {
    return positiveWireInteger(epoch) && positiveWireInteger(ownerGeneration) && scopePart(account.userId()) && scopePart(account.organizationId());
  }

  boolean fresh(long now) {
    return now >= 0 && expiresAt > now && expiresAt - now <= FRESH_MILLIS;
  }

  byte[] canonical(long epoch, AgentCredentials.Account account, long ownerGeneration) {
    return String.join("\n", PURPOSE, Long.toString(epoch), account.userId(), account.organizationId(), deviceId,
      enrollmentId, Long.toString(ownerGeneration), triggerId, Long.toString(revision), conversationId, digest,
      decision.wire, Long.toString(grantExpiresAt), id.toString(), Long.toString(expiresAt)).getBytes(StandardCharsets.UTF_8);
  }

  private static boolean scopePart(String value) { return value != null && SCOPE.matcher(value).matches(); }

  private static boolean positiveWireInteger(long value) { return value > 0 && value <= MAX_WIRE_INTEGER; }
}
