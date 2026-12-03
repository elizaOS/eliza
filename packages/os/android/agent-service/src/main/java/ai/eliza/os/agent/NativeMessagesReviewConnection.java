// spec/agent/schedule/triggers.md, "A scheduled Messages source needs the owner's current review of the exact occurrence"
package ai.eliza.os.agent;

import ai.eliza.os.agent.AgentService.ScheduledMessagesReviewDecision;
import ai.eliza.os.agent.AgentService.ScheduledMessagesReviewResult;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.time.ZoneId;
import java.util.Arrays;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executor;
import java.util.function.BooleanSupplier;
import org.json.JSONException;
import org.json.JSONObject;

final class NativeMessagesReviewConnection implements NativeMessagesReviewDialog.Port {
  static final String COMMIT = "/api/host/scheduled-messages-review";
  static final String PREPARE = COMMIT + "/prepare";
  static final int REQUEST_LIMIT = 4096;
  private static final int RESPONSE_LIMIT = 8192;

  interface Custody {
    AgentCredentials.Active current() throws Exception;
  }

  private final LaunchFrame.MessagesSigner signer;
  private final BooleanSupplier serving;
  private final Custody custody;
  private final AgentChannel channel;
  private final Executor work;

  NativeMessagesReviewConnection(LaunchFrame.MessagesSigner signer, BooleanSupplier serving, Custody custody,
      AgentChannel channel, Executor work) {
    this.signer = signer;
    this.serving = serving;
    this.custody = custody;
    this.channel = channel;
    this.work = work;
  }

  @Override public boolean current() { return serving.getAsBoolean() && channel.policy().servingEpoch() == signer.epoch; }

  @Override public CompletableFuture<NativeMessagesReviewDialog.Preview> prepare(NativeMessagesReview.Preparation requested) {
    return CompletableFuture.<CompletableFuture<NativeMessagesReviewDialog.Preview>>supplyAsync(() -> {
      try {
        var active = custody.current();
        if (!current()) return CompletableFuture.completedFuture(NativeMessagesReviewDialog.PreviewFailure.STALE);
        String proof = signer.sign(requested, active, System.currentTimeMillis()).orElse(null);
        if (proof == null) return CompletableFuture.completedFuture(NativeMessagesReviewDialog.PreviewFailure.STALE);
        return send(PREPARE, preparation(signer, requested, proof)).handle((response, failed) -> preview(response, signer));
      } catch (Exception unavailable) {
        return CompletableFuture.completedFuture(NativeMessagesReviewDialog.PreviewFailure.UNAVAILABLE);
      }
    }, work).thenCompose(reply -> reply);
  }

  @Override public CompletableFuture<ScheduledMessagesReviewResult> commit(NativeMessagesReviewDialog.Consent consent) {
    try {
      var active = custody.current();
      if (!current() || !signer.current(active, System.currentTimeMillis()))
        return CompletableFuture.completedFuture(ScheduledMessagesReviewResult.STALE);
      NativeMessagesReview confirmed = consent.take();
      if (confirmed == null) return CompletableFuture.completedFuture(ScheduledMessagesReviewResult.STALE);
      String proof = signer.sign(confirmed, active, System.currentTimeMillis()).orElse(null);
      if (proof == null) return CompletableFuture.completedFuture(ScheduledMessagesReviewResult.STALE);
      return send(COMMIT, decision(signer, confirmed, proof)).handle((response, failed) -> receipt(response));
    } catch (Exception unavailable) {
      return CompletableFuture.completedFuture(ScheduledMessagesReviewResult.UNAVAILABLE);
    }
  }

  private CompletableFuture<AgentChannel.Response> send(String path, byte[] body) {
    return channel.requestInLaunch(signer.epoch, "POST", path, body).whenComplete((response, failed) -> Arrays.fill(body, (byte) 0));
  }

  static String installedDevice(Path state) throws IOException {
    Path identity = state.resolve("agent-id");
    var info = Files.readAttributes(identity, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
    if (!info.isRegularFile() || info.size() > 37) throw new IOException("The local agent ID is unavailable");
    var bytes = ByteBuffer.allocate(38);
    try (var file = Files.newByteChannel(identity, StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS)) {
      while (bytes.hasRemaining() && file.read(bytes) > 0) {}
    }
    int length = bytes.position();
    if (length == 37 && bytes.get(36) == '\n') length--;
    if (length != 36) throw new IOException("The local agent ID is unavailable");
    String id = new String(bytes.array(), 0, length, StandardCharsets.US_ASCII);
    if (!uuid(id).toString().equals(id)) throw new IOException("The local agent ID is invalid");
    return id;
  }

  private static JSONObject scope(LaunchFrame.MessagesSigner signer, String deviceId, String triggerId, long revision,
      String conversationId, ScheduledMessagesReviewDecision decision, long grantExpiresAt, UUID id, long expiresAt)
      throws JSONException {
    return new JSONObject().put("ownerId", signer.owner.userId()).put("organizationId", signer.owner.organizationId())
      .put("ownerGeneration", signer.ownerGeneration).put("deviceId", deviceId).put("triggerId", triggerId)
      .put("revision", revision).put("conversationId", conversationId).put("decision", decision.wire)
      .put("grantExpiresAt", grantExpiresAt).put("id", id.toString()).put("expiresAt", expiresAt);
  }

  private static byte[] preparation(LaunchFrame.MessagesSigner signer, NativeMessagesReview.Preparation request, String proof)
      throws JSONException {
    return claim(scope(signer, request.deviceId(), request.triggerId(), request.revision(), request.conversationId(),
      request.decision(), request.grantExpiresAt(), request.id(), request.expiresAt()), proof);
  }

  private static byte[] decision(LaunchFrame.MessagesSigner signer, NativeMessagesReview request, String proof) throws JSONException {
    return claim(scope(signer, request.deviceId(), request.triggerId(), request.revision(), request.conversationId(),
      request.decision(), request.grantExpiresAt(), request.id(), request.expiresAt())
      .put("enrollmentId", request.enrollmentId()).put("digest", request.digest()), proof);
  }

  private static byte[] claim(JSONObject terms, String proof) throws JSONException {
    byte[] payload = new JSONObject().put("terms", terms).put("proof", proof).toString().getBytes(StandardCharsets.UTF_8);
    if (payload.length > REQUEST_LIMIT) throw new JSONException("The private review is too large");
    return payload;
  }

  private static NativeMessagesReviewDialog.Preview preview(AgentChannel.Response response, LaunchFrame.MessagesSigner signer) {
    if (response != null && response.status() == 409) return NativeMessagesReviewDialog.PreviewFailure.STALE;
    try {
      JSONObject body = successfulBody(response, 2);
      JSONObject terms = object(body, "terms", 13);
      if (!signer.matches(new AgentCredentials.Account(string(terms, "ownerId"), string(terms, "organizationId")),
          integer(terms, "ownerGeneration"))) return NativeMessagesReviewDialog.PreviewFailure.STALE;
      String id = string(terms, "id");
      UUID requestId = uuid(id);
      String enrollment = string(terms, "enrollmentId");
      if (!requestId.toString().equals(id) || !uuid(enrollment).toString().equals(enrollment))
        return NativeMessagesReviewDialog.PreviewFailure.UNAVAILABLE;
      var review = new NativeMessagesReview(string(terms, "deviceId"), enrollment, string(terms, "triggerId"),
        integer(terms, "revision"), string(terms, "conversationId"), string(terms, "digest"),
        choice(string(terms, "decision")), integer(terms, "grantExpiresAt"), requestId, integer(terms, "expiresAt"));
      JSONObject display = object(body, "display", 8);
      JSONObject chat = object(display, "conversation", 2);
      if (!string(display, "source").equals("sent-and-received-phone-sms-and-mms") ||
          !string(display, "window").equals("local-midnight-to-scheduled-time") ||
          !string(display, "processing").equals("configured-ai-writes-recap-from-message-text") ||
          !string(display, "delivery").equals("originating-conversation")) return NativeMessagesReviewDialog.PreviewFailure.UNAVAILABLE;
      return new NativeMessagesReviewDialog.Prepared(review, new NativeMessagesReviewDialog.Display(string(display, "workflowName"),
        string(display, "cronExpression"), ZoneId.of(string(display, "timeZone")), string(chat, "id"), string(chat, "title")));
    } catch (JSONException | RuntimeException unreadable) {
      return NativeMessagesReviewDialog.PreviewFailure.UNAVAILABLE;
    }
  }

  private static ScheduledMessagesReviewResult receipt(AgentChannel.Response response) {
    if (response != null && response.status() == 409) return ScheduledMessagesReviewResult.STALE;
    try {
      return switch (string(successfulBody(response, 1), "status")) {
        case "granted" -> ScheduledMessagesReviewResult.AUTHORIZED;
        case "revoked" -> ScheduledMessagesReviewResult.REVOKED;
        default -> ScheduledMessagesReviewResult.UNAVAILABLE;
      };
    } catch (JSONException unreadable) {
      return ScheduledMessagesReviewResult.UNAVAILABLE;
    }
  }

  private static ScheduledMessagesReviewDecision choice(String word) throws JSONException {
    return switch (word) {
      case "authorize" -> ScheduledMessagesReviewDecision.AUTHORIZE;
      case "revoke" -> ScheduledMessagesReviewDecision.REVOKE;
      default -> throw new JSONException("Invalid review decision");
    };
  }

  private static UUID uuid(String value) { return UUID.fromString(value); }

  private static JSONObject successfulBody(AgentChannel.Response response, int fields) throws JSONException {
    if (response == null || response.status() != 200 || response.body() == null || response.body().length > RESPONSE_LIMIT)
      throw new JSONException("The private review response is unavailable");
    return exact(new JSONObject(new String(response.body(), StandardCharsets.UTF_8)), fields);
  }

  private static JSONObject exact(JSONObject source, int fields) throws JSONException {
    if (source.length() != fields) throw new JSONException("Unexpected review response fields");
    return source;
  }

  private static JSONObject object(JSONObject source, String name, int fields) throws JSONException {
    return exact(source.getJSONObject(name), fields);
  }

  private static String string(JSONObject source, String name) throws JSONException {
    if (source.get(name) instanceof String text) return text;
    throw new JSONException("A review field is not text");
  }

  private static long integer(JSONObject source, String name) throws JSONException {
    Object value = source.get(name);
    if (value instanceof Long whole) return whole;
    if (value instanceof Integer whole) return whole.longValue();
    throw new JSONException("A review field is not an integer");
  }
}
