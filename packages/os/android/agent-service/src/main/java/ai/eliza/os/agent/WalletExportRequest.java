// spec/os/agentService/channel.md, "A call is refused before any I/O unless the agent is serving, its id is free and its list admits it"
package ai.eliza.os.agent;

import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.util.Arrays;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

final class WalletExportRequest {
  static final long EXPIRY_MILLIS = 30_000;
  private static final String CONTEXT = "eliza.native.wallet-export.v1";

  enum Family {
    EVM("evm", "EVM", "0x[0-9a-fA-F]{40}"), SOLANA("solana", "Solana", "[1-9A-HJ-NP-Za-km-z]{32,44}");

    final String wire, label, addressPattern;
    Family(String wire, String label, String addressPattern) {
      this.wire = wire; this.label = label; this.addressPattern = addressPattern;
    }

    static Family parse(String wire) {
      for (Family value : values()) if (value.wire.equals(wire)) return value;
      return null;
    }
  }

  record Target(Family family, String address) {
    static Target parse(String family, String address) {
      Family parsed = Family.parse(family);
      return parsed != null && address != null && address.length() <= 44 && address.matches(parsed.addressPattern)
        ? new Target(parsed, address) : null;
    }

    String read(AgentChannel.Response response) {
      byte[] body = response.body();
      if (body == null) return null;
      try {
        if (response.status() != 200 || body.length > 1024) return null;
        JSONObject decoded = new JSONObject(new String(body, StandardCharsets.UTF_8));
        if (!family.wire.equals(decoded.opt("family")) || !address.equals(decoded.opt("address"))
            || !(decoded.opt("privateKey") instanceof String key)) return null;
        if (family == Family.EVM) return key.matches("0x[0-9a-f]{64}") ? key : null;
        JSONArray bytes = new JSONArray(key);
        if (bytes.length() != 64) return null;
        for (int at = 0; at < bytes.length(); at++)
          if (!(bytes.opt(at) instanceof Integer number) || number < 0 || number > 255) return null;
        return key;
      } catch (JSONException malformed) {
        return null;
      } finally {
        Arrays.fill(body, (byte) 0);
      }
    }
  }

  record Owner(long epoch, AgentCredentials.Account account) {}

  private WalletExportRequest() {}

  static byte[] authorize(Owner owner, Target target, String encodedKey, UUID requestId, long expiresAt) throws GeneralSecurityException {
    String commitment = String.join("\n", CONTEXT, Long.toString(owner.epoch()), owner.account().userId(),
      owner.account().organizationId(), target.family.wire, target.address, requestId.toString(), Long.toString(expiresAt));
    Map<String, Object> request = new LinkedHashMap<>();
    request.put("family", target.family.wire);
    request.put("address", target.address);
    return sign(request, commitment, encodedKey, requestId, expiresAt);
  }

  static byte[] sign(Map<String, Object> request, String commitment, String encodedKey, UUID requestId, long expiresAt)
      throws GeneralSecurityException {
    Mac mac = Mac.getInstance("HmacSHA256");
    byte[] key = Base64.getUrlDecoder().decode(encodedKey);
    try {
      mac.init(new SecretKeySpec(key, "HmacSHA256"));
      request.put("requestId", requestId.toString());
      request.put("expiresAt", BigDecimal.valueOf(expiresAt));
      request.put("proof", hex(mac.doFinal(commitment.getBytes(StandardCharsets.UTF_8))));
      return AgentConfig.json(request).getBytes(StandardCharsets.UTF_8);
    } finally {
      Arrays.fill(key, (byte) 0);
    }
  }

  static String hex(byte[] bytes) {
    StringBuilder value = new StringBuilder(bytes.length * 2);
    for (byte unit : bytes) value.append(Character.forDigit((unit >> 4) & 15, 16)).append(Character.forDigit(unit & 15, 16));
    return value.toString();
  }
}
