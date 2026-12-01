// spec/os/agentService/channel.md, "A call is refused before any I/O unless the agent is serving, its id is free and its list admits it"
package ai.eliza.os.agent;

import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.json.JSONException;
import org.json.JSONObject;

final class WalletImportRequest {
  static final int KEY_LIMIT = 512;
  private static final String CONTEXT = "eliza.native.wallet-import-";
  private static final String DIGEST_CONTEXT = "wallet-key-import-v1";
  private static final String UUID_V4 = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";

  record Preview(String id, WalletExportRequest.Target target, String digest, long expiresAt) {}
  record Outcome(String kind, WalletExportRequest.Target target) {}
  enum Action {
    COMMIT("commit"), CANCEL("cancel"), RECOVER("recover");
    final String wire;
    Action(String wire) { this.wire = wire; }
  }

  private WalletImportRequest() {}

  static String digest(String secret) throws GeneralSecurityException {
    byte[] input = AgentConfig.json(List.of(DIGEST_CONTEXT, secret)).getBytes(StandardCharsets.UTF_8);
    try {
      return WalletExportRequest.hex(MessageDigest.getInstance("SHA-256").digest(input));
    } finally {
      Arrays.fill(input, (byte) 0);
    }
  }

  static byte[] preview(WalletExportRequest.Owner owner, WalletExportRequest.Family family, String secret,
      String digest, String encodedKey, UUID requestId, long expiresAt) throws GeneralSecurityException {
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("family", family.wire);
    body.put("privateKey", secret);
    body.put("keyDigest", digest);
    String commitment = String.join("\n", CONTEXT + "preview.v1", Long.toString(owner.epoch()), owner.account().userId(),
      owner.account().organizationId(), family.wire, digest, requestId.toString(), Long.toString(expiresAt));
    return WalletExportRequest.sign(body, commitment, encodedKey, requestId, expiresAt);
  }

  static Preview readPreview(AgentChannel.Response response, WalletExportRequest.Family family, String digest, long now) {
    JSONObject data = read(response);
    if (data == null || !family.wire.equals(data.opt("family")) || !digest.equals(data.opt("keyDigest"))
        || !(data.opt("previewId") instanceof String id) || !id.matches(UUID_V4)
        || !(data.opt("expiresAt") instanceof Number expiry) || !(data.opt("address") instanceof String address)) return null;
    long expiryTime = expiry.longValue();
    if (expiry.doubleValue() != expiryTime || expiryTime <= now || expiryTime > now + WalletExportRequest.EXPIRY_MILLIS) return null;
    WalletExportRequest.Target target = WalletExportRequest.Target.parse(family.wire, address);
    return target == null ? null : new Preview(id, target, digest, expiryTime);
  }

  static byte[] finish(WalletExportRequest.Owner owner, Preview preview, Action action, String encodedKey, UUID requestId,
      long expiresAt) throws GeneralSecurityException {
    String family = preview.target.family().wire;
    String address = preview.target.address();
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("action", action.wire);
    body.put("previewId", preview.id);
    body.put("family", family);
    body.put("address", address);
    body.put("keyDigest", preview.digest);
    String commitment = String.join("\n", CONTEXT + action.wire + ".v1", Long.toString(owner.epoch()), owner.account().userId(),
      owner.account().organizationId(), family, address, preview.digest, preview.id, requestId.toString(), Long.toString(expiresAt));
    return WalletExportRequest.sign(body, commitment, encodedKey, requestId, expiresAt);
  }

  static Outcome readFinish(AgentChannel.Response response, Preview preview, Action action) {
    JSONObject data = read(response);
    if (data == null || !preview.target.family().wire.equals(data.opt("family"))
        || !preview.target.address().equals(data.opt("address")) || !(data.opt("kind") instanceof String kind)) return null;
    boolean expected = action == Action.CANCEL ? kind.equals("cancelled") : kind.equals("added") || kind.equals("alreadyHeld");
    return expected ? new Outcome(kind, preview.target) : null;
  }

  private static JSONObject read(AgentChannel.Response response) {
    byte[] body = response.body();
    if (body == null) return null;
    try {
      return response.status() == 200 && body.length <= 1024
        ? new JSONObject(new String(body, StandardCharsets.UTF_8)) : null;
    } catch (JSONException malformed) {
      return null;
    } finally {
      Arrays.fill(body, (byte) 0);
    }
  }
}
