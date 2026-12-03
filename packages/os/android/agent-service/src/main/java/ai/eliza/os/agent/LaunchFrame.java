// spec/agent/host/launch.md, "The launch frame is one stdin line with the token, the epoch, and the optional credential and storage key"; spec/agent/host/launch.md, "Only the epoch and the credential version of a frame may be shown, never the token, the credential or the storage key"
package ai.eliza.os.agent;

import java.math.BigDecimal;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

public final class LaunchFrame {
  public static final int VERSION = 1;
  private static final SecureRandom RANDOM = new SecureRandom();

  public record Credential(long version, String value) {
    public Credential {
      if (version < 1 || !AgentConfig.nonblank(value)) throw new IllegalArgumentException("A launch credential needs a positive version and a value");
    }
    public static Credential of(AgentCredentials.Active active) { return active == null ? null : new Credential(active.version(), active.value()); }
    @Override public String toString() { return "LaunchFrame.Credential(" + version + ")"; }
  }

  public final long epoch;
  private final String token, storageKey, nativeWalletKey;
  private final Credential credential;
  private final NativeMessagesReviewKey nativeMessagesReviewKey;
  private final ScheduledMessagesTransport.Endpoint messagesEndpoint;

  private record NativeMessagesReviewKey(AgentCredentials.Account owner, long ownerGeneration, byte[] bytes) {}

  private LaunchFrame(String token, long epoch, Credential credential, String storageKey, String nativeWalletKey,
      NativeMessagesReviewKey nativeMessagesReviewKey, ScheduledMessagesTransport.Endpoint messagesEndpoint) {
    if (!AgentConfig.nonblank(token) || epoch < 1 || (storageKey != null && !AgentConfig.nonblank(storageKey)))
      throw new IllegalArgumentException("A launch frame needs a token, a positive epoch and a nonblank storage key when it has one");
    this.token = token;
    this.epoch = epoch;
    this.credential = credential;
    this.storageKey = storageKey;
    this.nativeWalletKey = nativeWalletKey;
    this.nativeMessagesReviewKey = nativeMessagesReviewKey;
    this.messagesEndpoint = messagesEndpoint;
  }

  public static LaunchFrame first(String token, long epoch, Credential credential, String storageKey) {
    return new LaunchFrame(token, epoch, credential, storageKey, null, null, null);
  }

  LaunchFrame withNativeWalletKey(String key) {
    return new LaunchFrame(token, epoch, credential, storageKey, key, nativeMessagesReviewKey, messagesEndpoint);
  }

  LaunchFrame withNativeMessagesReviews(AgentCredentials.Active active) {
    AgentCredentials.Account owner = active.account();
    long ownerGeneration = active.ownerGeneration();
    if (nativeMessagesReviewKey != null) {
      if (!nativeMessagesReviewKey.owner().equals(owner) || nativeMessagesReviewKey.ownerGeneration() != ownerGeneration)
        throw new IllegalArgumentException("A native Messages key belongs to one launch owner generation");
      return this;
    }
    if (storageKey == null || !NativeMessagesReview.eligible(epoch, owner, ownerGeneration)) return this;
    byte[] key = new byte[32];
    RANDOM.nextBytes(key);
    return new LaunchFrame(token, epoch, credential, storageKey, nativeWalletKey,
      new NativeMessagesReviewKey(owner, ownerGeneration, key), messagesEndpoint);
  }

  boolean holdsNativeMessagesReviewKey() { return nativeMessagesReviewKey != null; }

  LaunchFrame withNativeMessagesTransport(ScheduledMessagesTransport.Endpoint endpoint) {
    if (!holdsNativeMessagesReviewKey() || messagesEndpoint != null)
      throw new IllegalArgumentException("A scheduled Messages reader belongs to one reviewed native launch");
    return new LaunchFrame(token, epoch, credential, storageKey, nativeWalletKey, nativeMessagesReviewKey, endpoint);
  }

  Optional<String> signMessagesReview(NativeMessagesReview review, AgentCredentials.Active current, long now) throws GeneralSecurityException {
    if (!review.fresh(now) || !currentMessagesOwner(current, now)) return Optional.empty();
    return Optional.of(signMessagesProof(review.canonical(epoch, nativeMessagesReviewKey.owner(), nativeMessagesReviewKey.ownerGeneration())));
  }

  Optional<String> signMessagesReviewPreparation(NativeMessagesReview.Preparation prepare, AgentCredentials.Active current, long now)
      throws GeneralSecurityException {
    if (!prepare.fresh(now) || !currentMessagesOwner(current, now)) return Optional.empty();
    return Optional.of(signMessagesProof(prepare.canonical(epoch, nativeMessagesReviewKey.owner(), nativeMessagesReviewKey.ownerGeneration())));
  }

  private boolean currentMessagesOwner(AgentCredentials.Active current, long now) {
    return nativeMessagesReviewKey != null && current != null && current.expiresAt() > now &&
      nativeMessagesReviewKey.owner().equals(current.account()) && nativeMessagesReviewKey.ownerGeneration() == current.ownerGeneration();
  }

  private String signMessagesProof(byte[] canonical) throws GeneralSecurityException {
    Mac hmac = Mac.getInstance("HmacSHA256");
    hmac.init(new SecretKeySpec(nativeMessagesReviewKey.bytes(), "HmacSHA256"));
    return String.format(Locale.ROOT, "%064x", new BigInteger(1, hmac.doFinal(canonical)));
  }

  public LaunchFrame next(String token, Credential credential, String storageKey) {
    if (credential != null && credential.version() < credentialVersion())
      throw new IllegalArgumentException("A later launch never names an older credential version");
    return new LaunchFrame(token, epoch + 1, credential, storageKey, null, null, null);
  }

  public static String newToken() {
    byte[] bytes = new byte[32];
    RANDOM.nextBytes(bytes);
    return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
  }

  public long credentialVersion() { return credential == null ? 0 : credential.version(); }

  public boolean accepts(Credential pushed) { return pushed != null && pushed.version() > credentialVersion(); }

  public boolean holdsToken(String presented) {
    return presented != null && MessageDigest.isEqual(token.getBytes(StandardCharsets.UTF_8), presented.getBytes(StandardCharsets.UTF_8));
  }

  public byte[] encode() {
    Map<String, Object> frame = new LinkedHashMap<>();
    frame.put("version", BigDecimal.valueOf(VERSION));
    frame.put("token", token);
    frame.put("epoch", BigDecimal.valueOf(epoch));
    if (credential != null) {
      Map<String, Object> held = new LinkedHashMap<>();
      held.put("version", BigDecimal.valueOf(credential.version()));
      held.put("value", credential.value());
      frame.put("credential", held);
    }
    if (storageKey != null) frame.put("storageKey", storageKey);
    if (nativeWalletKey != null) frame.put("nativeWalletKey", nativeWalletKey);
    if (nativeMessagesReviewKey != null) {
      frame.put("nativeMessagesReviewKey", Base64.getUrlEncoder().withoutPadding().encodeToString(nativeMessagesReviewKey.bytes()));
      frame.put("nativeMessagesReviewOwnerGeneration", BigDecimal.valueOf(nativeMessagesReviewKey.ownerGeneration()));
    }
    if (messagesEndpoint != null) {
      frame.put("nativeScheduledMessages", Map.of("port", BigDecimal.valueOf(messagesEndpoint.port()), "token", messagesEndpoint.token()));
    }
    return (AgentConfig.json(frame) + "\n").getBytes(StandardCharsets.UTF_8);
  }

  @Override public String toString() { return "LaunchFrame(epoch=" + epoch + ", credentialVersion=" + credentialVersion() + ")"; }
}
