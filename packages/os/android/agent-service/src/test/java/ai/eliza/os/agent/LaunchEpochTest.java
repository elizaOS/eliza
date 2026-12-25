// spec/os/agentService/lifecycle.md, "A start begins a new launch only from Stopped or Failed, and a start asked during a stop runs after the exit"; spec/os/agentService/lifecycle.md, "A failure no check names fails a checking launch as Runtime at once, and a spawned or running one after its child exits"; spec/os/agentService/channel.md, "Retiring the serving launch fails every pending call with Restarted and drops its late frames"
// spec/agent/access/auth.md, "An approval of scheduled Messages names the launch, owner, device, and exact review"; spec/agent/host/launch.md, "Only the epoch and the credential version of a frame may be shown, never the token, the credential or the storage key"
package ai.eliza.os.agent;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.Base64;
import java.util.HexFormat;
import java.util.OptionalLong;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.json.JSONException;
import org.json.JSONObject;
import org.junit.Test;

public final class LaunchEpochTest {
  private static final ChildJournal.Processes NO_PROCESSES = new ChildJournal.Processes() {
    @Override public OptionalLong startTime(int pid) { return OptionalLong.empty(); }
    @Override public void kill(int pid) {}
  };

  @Test public void theScheduledReaderEndpointStaysInTheExactPrivateLaunchFrame() throws Exception {
    var owner = new AgentCredentials.Account("owner", "org");
    var first = LaunchFrame.first(LaunchFrame.newToken(), 4, null, "sealed");
    try (var transport = ScheduledMessagesTransport.open(() -> true,
      (window, current, canceled) -> CompletableFuture.completedFuture(ScheduledMessagesTransport.Unavailable.INSTANCE))) {
      assertThrows(IllegalArgumentException.class, () -> first.withNativeMessagesTransport(transport.endpoint()));
      var framed = first.withNativeMessagesReviews(active(owner, 2)).withNativeMessagesTransport(transport.endpoint());
      var stdin = stdin(framed);
      var descriptor = stdin.getJSONObject("nativeScheduledMessages");
      assertEquals(transport.endpoint().port(), descriptor.getInt("port"));
      assertTrue(transport.endpoint().token().equals(descriptor.getString("token")));
      assertFalse(framed.holdsToken(descriptor.getString("token")));
      assertFalse(stdin.getString("nativeMessagesReviewKey").equals(descriptor.getString("token")));
      assertFalse(framed.toString().contains(descriptor.getString("token")));
      assertFalse(stdin(framed.next(LaunchFrame.newToken(), null, "sealed")).has("nativeScheduledMessages"));
    }
  }

  private static ChildJournal journalAt(long epoch) throws Exception {
    ChildJournal journal = new ChildJournal(Files.createTempDirectory("launch-epoch").resolve("child"), NO_PROCESSES, directory -> {});
    for (long next = 1; next <= epoch; next++) journal.reserveLaunch(next);
    return journal;
  }

  private static AgentPolicy policyOver(ChildJournal journal, ChannelPolicy channel) throws Exception {
    return new AgentPolicy("account", null, journal.lastEpoch(), 0, next -> {
      long epoch = channel.firstOpenable(next);
      journal.reserveLaunch(epoch);
      return epoch;
    });
  }

  @Test public void aLaunchAfterAnotherRunnerServedTheChannelNumbersItselfAboveItAndIsServed() throws Exception {
    ChannelPolicy channel = new ChannelPolicy();
    assertTrue(channel.open(1001, "other-runner").allowed());
    assertTrue(channel.retire(1001).allowed());
    ChildJournal journal = journalAt(35);
    AgentPolicy policy = policyOver(journal, channel);

    policy.step(new AgentPolicy.CredentialArrived(1, null));
    AgentPolicy.Step started = policy.step(new AgentPolicy.Start());

    long epoch = started.state().epoch();
    assertEquals(1002, epoch);
    assertEquals(1002, journal.lastEpoch());
    assertTrue(channel.open(epoch, "service").allowed());
    assertEquals(epoch, channel.servingEpoch());
  }

  @Test public void aLaunchTheChannelRefusesEndsFailedNotRunning() throws Exception {
    ChannelPolicy channel = new ChannelPolicy();
    AgentPolicy policy = policyOver(journalAt(0), channel);
    policy.step(new AgentPolicy.CredentialArrived(1, null));
    policy.step(new AgentPolicy.Start());
    policy.step(new AgentPolicy.ReapStale());
    policy.step(new AgentPolicy.LaunchHook(false, null));
    assertTrue(policy.step(new AgentPolicy.Spawned()).accepted());
    long epoch = policy.state().epoch();
    assertTrue(channel.open(epoch + 5, "other-runner").allowed());

    assertEquals(false, channel.open(epoch, "service").allowed());
    policy.step(new AgentPolicy.FailUnclassified("The agent channel refused epoch " + epoch));
    policy.step(new AgentPolicy.ObserveExit(0));

    AgentPolicy.Status status = policy.status(0);
    assertEquals("failed", status.state());
    assertEquals("runtime", status.failure());
  }

  @Test public void aNativeMessagesReviewUsesTheSameCanonicalBytesAsTheHost() throws Exception {
    var owner = new AgentCredentials.Account("owner", "org");
    var current = active(owner, 2);
    var review = review(NativeMessagesReview.Decision.AUTHORIZE, 80_000);
    var canonical = String.join("\n", "eliza.native.scheduled-messages-review.v1", "4", "owner", "org", "phone",
      "enrollment", "2", "daily", "3", "origin", "a".repeat(64), "authorize", "80000", review.id().toString(), "35000");
    assertEquals(canonical, new String(review.canonical(4, owner, 2), StandardCharsets.UTF_8));

    byte[] hostFixtureKey = new byte[32];
    Arrays.fill(hostFixtureKey, (byte) 6);
    var encodedFixture = Base64.getUrlEncoder().withoutPadding().encodeToString(hostFixtureKey);
    assertEquals("9a948e75538d3b377d3401ce777a9c0868093c048f61b2add48536314139c8c4", proof(encodedFixture, canonical));

    var frame = LaunchFrame.first(LaunchFrame.newToken(), 4, null, "sealed").withNativeMessagesReviews(current);
    var stdin = stdin(frame);
    var key = stdin.getString("nativeMessagesReviewKey");
    assertEquals(2, stdin.getInt("nativeMessagesReviewOwnerGeneration"));
    assertEquals(32, Base64.getUrlDecoder().decode(key).length);
    assertEquals(key, Base64.getUrlEncoder().withoutPadding().encodeToString(Base64.getUrlDecoder().decode(key)));
    var signature = frame.messagesSigner().sign(review, current, 5_000).orElseThrow();
    assertEquals(proof(key, canonical), signature);
    assertNotEquals(signature, frame.messagesSigner().sign(review(NativeMessagesReview.Decision.REVOKE, 80_000), current, 5_000).orElseThrow());
    assertNotEquals(signature, frame.messagesSigner().sign(review(NativeMessagesReview.Decision.AUTHORIZE, 80_001), current, 5_000).orElseThrow());
    assertTrue(frame.messagesSigner().sign(review, current, 4_999).isEmpty());
    assertTrue(frame.messagesSigner().sign(review, current, 35_000).isEmpty());
    assertTrue(frame.messagesSigner().sign(review(NativeMessagesReview.Decision.AUTHORIZE, 5_000), current, 5_000).isEmpty());
    assertFalse(frame.messagesSigner().sign(review(NativeMessagesReview.Decision.REVOKE, 5_000), current, 5_000).isEmpty());
    assertThrows(IllegalArgumentException.class, () -> new NativeMessagesReview("phone\nrole", "enrollment", "daily",
      3, "origin", "a".repeat(64), NativeMessagesReview.Decision.AUTHORIZE, 80_000, review.id(), 35_000));

    var prepare = new NativeMessagesReview.Preparation("phone", "daily", 3, "origin",
      NativeMessagesReview.Decision.AUTHORIZE, 80_000, review.id(), 35_000);
    var prepareBytes = new String(prepare.canonical(4, owner, 2), StandardCharsets.UTF_8);
    assertEquals("bcf8d61b5ad08474e6136c1024277a3b3e76e878a48b0ccfd5be7cbc35adcff8", proof(encodedFixture, prepareBytes));
    var preparationProof = frame.messagesSigner().sign(prepare, current, 5_000).orElseThrow();
    assertEquals(proof(key, prepareBytes), preparationProof);
    assertNotEquals(signature, preparationProof);
    assertTrue(frame.messagesSigner().sign(prepare, active(owner, 3), 5_000).isEmpty());
    assertTrue(frame.messagesSigner().sign(prepare, current, 35_000).isEmpty());
  }

  @Test public void theMessagesKeyIsIndependentOfWalletAndStaysInTheCurrentPrivateFrame() throws Exception {
    var owner = new AgentCredentials.Account("owner", "org");
    var other = new AgentCredentials.Account("other", "org");
    var current = active(owner, 2);
    var review = review(NativeMessagesReview.Decision.AUTHORIZE, 80_000);
    var wallet = LaunchFrame.newToken();
    var first = LaunchFrame.first(LaunchFrame.newToken(), 4, null, "sealed")
      .withNativeMessagesReviews(current).withNativeWalletKey(wallet);
    var firstStdin = stdin(first);
    var firstKey = firstStdin.getString("nativeMessagesReviewKey");
    var firstProof = first.messagesSigner().sign(review, current, 5_000).orElseThrow();
    assertNotEquals(wallet, firstKey);
    assertEquals(wallet, firstStdin.getString("nativeWalletKey"));
    assertFalse(first.holdsToken(firstKey));
    assertEquals("LaunchFrame(epoch=4, credentialVersion=0)", first.toString());
    assertFalse(first.toString().contains(firstKey));
    assertThrows(IllegalArgumentException.class, () -> first.withNativeMessagesReviews(active(other, 2)));
    assertThrows(IllegalArgumentException.class, () -> first.withNativeMessagesReviews(active(owner, 3)));
    assertTrue(first.messagesSigner().sign(review, active(owner, 3), 5_000).isEmpty());
    assertTrue(first.messagesSigner().sign(review, null, 5_000).isEmpty());
    var refreshed = new AgentCredentials.Active(5, "renewed", 90_000, owner, 2);
    assertEquals(firstProof, first.messagesSigner().sign(review, refreshed, 5_000).orElseThrow());
    assertFalse(stdin(LaunchFrame.first(LaunchFrame.newToken(), 4, null, null).withNativeMessagesReviews(active(owner, 2)))
      .has("nativeMessagesReviewKey"));
    assertFalse(stdin(LaunchFrame.first(LaunchFrame.newToken(), 4, null, "sealed").withNativeMessagesReviews(active(owner, 0)))
      .has("nativeMessagesReviewKey"));

    var after = first.next(LaunchFrame.newToken(), null, "sealed");
    assertEquals(5, after.epoch);
    assertFalse(stdin(after).has("nativeWalletKey"));
    assertFalse(stdin(after).has("nativeMessagesReviewKey"));
    assertFalse(stdin(after).has("nativeMessagesReviewOwnerGeneration"));
    assertNull(after.messagesSigner());
    var second = after.withNativeMessagesReviews(current);
    var secondKey = stdin(second).getString("nativeMessagesReviewKey");
    var secondTerms = new String(review.canonical(second.epoch, owner, 2), StandardCharsets.UTF_8);
    assertNotEquals(firstKey, secondKey);
    assertNotEquals(firstProof, proof(firstKey, secondTerms));
    assertNotEquals(firstProof, second.messagesSigner().sign(review, current, 5_000).orElseThrow());
    assertEquals(proof(secondKey, secondTerms), second.messagesSigner().sign(review, current, 5_000).orElseThrow());
    first.messagesSigner().retire();
    assertTrue(first.messagesSigner().sign(review, current, 5_000).isEmpty());
  }

  @Test public void signedOutOrExpiredCredentialsAreNotTreatedAsSignedInAndDropForeground() throws Exception {
    var owner = new AgentCredentials.Account("owner", "org");
    var future = new AgentCredentials.Active(1, "synthetic-device-key", System.currentTimeMillis() + 60_000L, owner, 1);
    var expired = new AgentCredentials.Active(2, "synthetic-device-key", System.currentTimeMillis() - 1_000L, owner, 1);
    try {
      AgentService.useCredentials(AgentCredentials.NONE);
      assertTrue(AgentService.signedIn());
      AgentService.useCredentials(fixedCredentials(null));
      assertFalse(AgentService.signedIn());
      AgentService.useCredentials(fixedCredentials(expired));
      assertFalse(AgentService.signedIn());
      AgentService.useCredentials(fixedCredentials(future));
      assertTrue(AgentService.signedIn());
    } finally {
      AgentService.useCredentials(AgentCredentials.NONE);
    }

    AgentPolicy policy = policyOver(journalAt(0), new ChannelPolicy());
    assertTrue(AgentService.shouldDropForeground(policy.state()));

    policy.step(new AgentPolicy.Start());
    assertFalse(AgentService.shouldDropForeground(policy.state()));

    policy.step(new AgentPolicy.ReapStale());
    policy.step(new AgentPolicy.Refuse(AgentPolicy.Cause.CREDENTIAL, "no current device credential"));
    assertEquals(AgentPolicy.Phase.FAILED, policy.state().phase());
    assertEquals(AgentPolicy.Cause.CREDENTIAL, policy.state().failure());
    assertTrue(AgentService.shouldDropForeground(policy.state()));

    policy.step(new AgentPolicy.Start());
    policy.step(new AgentPolicy.ReapStale());
    policy.step(new AgentPolicy.Refuse(AgentPolicy.Cause.PAYLOAD, "bad digest"));
    assertFalse(AgentService.shouldDropForeground(policy.state()));

    policy.step(new AgentPolicy.Start());
    policy.step(new AgentPolicy.ReapStale());
    policy.step(new AgentPolicy.Refuse(AgentPolicy.Cause.STORAGE, "corrupt db"));
    assertFalse(AgentService.shouldDropForeground(policy.state()));
  }

  @Test public void startDeliveredBeforeDestroyRevivesSelfStoppedInstanceAndIgnoresStaleStart() {
    var lock = new Object();
    var epochLock = new Object();
    var slot = new java.util.concurrent.atomic.AtomicReference<String>();
    var first = new AgentService.InstanceLifecycle<>(lock, epochLock, slot::get, slot::set, "first");

    first.attach();
    assertEquals("first", slot.get());
    assertFalse(first.isStoppingSelf());
    assertTrue(first.acceptsCredentialSync());

    first.recordStart(1);
    assertTrue(first.markStoppingSelf(1));
    assertTrue(first.isStoppingSelf());
    assertNull(slot.get());
    assertFalse(first.acceptsCredentialSync());

    // A new onStartCommand on the same instance before onDestroy revives live tracking and clears stoppingSelf.
    first.recordStart(2);
    assertTrue(first.isStaleStart(1));
    assertFalse(first.isStaleStart(2));
    assertTrue(first.reviveForStart());
    assertEquals("first", slot.get());
    assertFalse(first.isStoppingSelf());
    assertTrue(first.acceptsCredentialSync());
    // A late settled callback for startId=1 cannot drop or stop-self the revived instance.
    assertFalse(first.markStoppingSelf(1));
    assertEquals("first", slot.get());
    assertTrue(first.acceptsCredentialSync());

    // After onDestroy, the destroyed instance can never be revived, and a replacement stays intact.
    first.markDestroyed();
    assertNull(slot.get());
    assertFalse(first.acceptsCredentialSync());
    assertFalse(first.reviveForStart());
    assertNull(slot.get());

    var second = new AgentService.InstanceLifecycle<>(lock, epochLock, slot::get, slot::set, "second");
    second.attach();
    first.markDestroyed();
    assertEquals("second", slot.get());
    assertTrue(second.acceptsCredentialSync());
  }

  private static AgentCredentials fixedCredentials(AgentCredentials.Active current) {
    return new AgentCredentials() {
      @Override public Active current() { return current; }
      @Override public StorageKey storageKey(Account account, long epoch) { return null; }
    };
  }

  private static NativeMessagesReview review(NativeMessagesReview.Decision decision, long grantExpiry) {
    return new NativeMessagesReview("phone", "enrollment", "daily", 3, "origin", "a".repeat(64), decision,
      grantExpiry, UUID.fromString("b9faa1ab-338f-49f4-a9b4-3615880a290f"), 35_000);
  }

  private static AgentCredentials.Active active(AgentCredentials.Account owner, long ownerGeneration) {
    return new AgentCredentials.Active(4, "synthetic-device-key", 80_000, owner, ownerGeneration);
  }

  private static JSONObject stdin(LaunchFrame frame) throws JSONException {
    return new JSONObject(new String(frame.encode(), StandardCharsets.UTF_8));
  }

  private static String proof(String encodedKey, String payload) throws Exception {
    var hmac = Mac.getInstance("HmacSHA256");
    hmac.init(new SecretKeySpec(Base64.getUrlDecoder().decode(encodedKey), "HmacSHA256"));
    return HexFormat.of().formatHex(hmac.doFinal(payload.getBytes(StandardCharsets.UTF_8)));
  }
}
