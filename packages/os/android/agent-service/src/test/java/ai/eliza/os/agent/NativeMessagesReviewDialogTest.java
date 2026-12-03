// spec/agent/schedule/triggers.md, "A scheduled Messages source needs the owner's current review of the exact occurrence"
package ai.eliza.os.agent;

import static ai.eliza.os.agent.AgentService.ScheduledMessagesReviewDecision.AUTHORIZE;
import static ai.eliza.os.agent.AgentService.ScheduledMessagesReviewDecision.REVOKE;
import static ai.eliza.os.agent.AgentService.ScheduledMessagesReviewResult.AUTHORIZED;
import static ai.eliza.os.agent.AgentService.ScheduledMessagesReviewResult.DISMISSED;
import static ai.eliza.os.agent.AgentService.ScheduledMessagesReviewResult.REVOKED;
import static ai.eliza.os.agent.AgentService.ScheduledMessagesReviewResult.STALE;
import static ai.eliza.os.agent.AgentService.ScheduledMessagesReviewResult.UNAVAILABLE;
import static org.junit.Assert.*;

import android.app.Activity;
import android.app.AlertDialog;
import android.view.WindowManager;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;
import org.json.JSONException;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;
import org.robolectric.android.controller.ActivityController;
import org.robolectric.shadow.api.Shadow;
import org.robolectric.shadows.ShadowAlertDialog;
import org.robolectric.shadows.ShadowLooper;
import org.robolectric.shadows.ShadowViewRootImpl;
import org.robolectric.util.ReflectionHelpers;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = {29, 35})
public final class NativeMessagesReviewDialogTest {
  @Test public void thePrivateChannelPreparesWithoutAnEnrollmentAndQueuesOnlyExactNativeConsent() throws Exception {
    try (ConnectedFixture fixture = new ConnectedFixture()) {
      AlertDialog shown = fixture.show();
      assertEquals(List.of(NativeMessagesReviewConnection.PREPARE), fixture.calls.stream().map(WireCall::path).toList());
      JSONObject prepared = fixture.calls.get(0).body();
      assertFalse(prepared.getJSONObject("terms").has("enrollmentId"));
      shown.getButton(AlertDialog.BUTTON_POSITIVE).performClick();
      await(() -> !fixture.outcomes.isEmpty());
      assertEquals(List.of(AUTHORIZED), fixture.outcomes);
      assertEquals(List.of(NativeMessagesReviewConnection.PREPARE, NativeMessagesReviewConnection.COMMIT),
        fixture.calls.stream().map(WireCall::path).toList());
      JSONObject committed = fixture.calls.get(1).body();
      JSONObject terms = committed.getJSONObject("terms");
      assertNotEquals(prepared.getString("proof"), committed.getString("proof"));
      assertEquals(List.of("phone", "recap", "origin-chat", ConnectedFixture.ENROLLMENT, fixture.request.id().toString()),
        List.of(terms.getString("deviceId"), terms.getString("triggerId"), terms.getString("conversationId"),
          terms.getString("enrollmentId"), terms.getString("id")));
      assertEquals(7, terms.getInt("revision"));
      assertEquals(fixture.request.grantExpiresAt(), terms.getLong("grantExpiresAt"));
    }
  }

  @Test public void anEarlierLaunchAndANewOwnerTenureCannotSubmitTheShownReview() throws Exception {
    try (ConnectedFixture fixture = new ConnectedFixture()) {
      AlertDialog shown = fixture.show();
      assertTrue(fixture.channel.retire(4));
      assertTrue(fixture.channel.open(5, "next-child-token", Path.of("resident-next.sock")));
      shown.getButton(AlertDialog.BUTTON_POSITIVE).performClick();
      await(() -> !fixture.outcomes.isEmpty());
      assertEquals(List.of(STALE), fixture.outcomes);
      var refused = fixture.channel.requestInLaunch(4, "POST", NativeMessagesReviewConnection.COMMIT, new byte[0]);
      assertTrue(refused.isCompletedExceptionally());
      assertEquals(List.of(NativeMessagesReviewConnection.PREPARE), fixture.calls.stream().map(WireCall::path).toList());
    }
    try (ConnectedFixture fixture = new ConnectedFixture()) {
      AlertDialog shown = fixture.show();
      var first = fixture.active.get();
      fixture.active.set(new AgentCredentials.Active(6, "replacement", first.expiresAt(), first.account(), 3));
      shown.getButton(AlertDialog.BUTTON_POSITIVE).performClick();
      await(() -> !fixture.outcomes.isEmpty());
      assertEquals(List.of(STALE), fixture.outcomes);
      assertEquals(List.of(NativeMessagesReviewConnection.PREPARE), fixture.calls.stream().map(WireCall::path).toList());
    }
  }

  @Test public void approvalSubmitsTheExactDisplayedTermsOnceFromTheNativeButton() {
    try (Fixture fixture = new Fixture(AUTHORIZE)) {
      var prepared = fixture.exact();
      AlertDialog shown = fixture.show(prepared);
      assertTrue(fixture.port.commits.isEmpty());
      assertTrue((shown.getWindow().getAttributes().flags & WindowManager.LayoutParams.FLAG_SECURE) != 0);

      var positive = shown.getButton(AlertDialog.BUTTON_POSITIVE);
      positive.performClick();
      positive.performClick();
      assertEquals(List.of(prepared.terms()), fixture.port.commits);
      assertFalse(shown.isShowing());
      assertTrue(fixture.outcomes.isEmpty());

      fixture.port.receipt.complete(AUTHORIZED);
      ShadowLooper.idleMainLooper();
      assertEquals(List.of(AUTHORIZED), fixture.outcomes);
    }
  }

  @Test public void revocationSubmitsItsOwnTermsAndAStaleReviewDoesNotRetry() {
    try (Fixture fixture = new Fixture(REVOKE)) {
      var prepared = fixture.exact();
      AlertDialog shown = fixture.show(prepared);
      fixture.port.receipt.complete(REVOKED);
      shown.getButton(AlertDialog.BUTTON_POSITIVE).performClick();
      ShadowLooper.idleMainLooper();
      assertEquals(List.of(prepared.terms()), fixture.port.commits);
      assertEquals(List.of(REVOKED), fixture.outcomes);
    }
    try (Fixture fixture = new Fixture(REVOKE)) {
      var prepared = fixture.exact();
      AlertDialog shown = fixture.show(prepared);
      fixture.port.receipt.complete(STALE);
      shown.getButton(AlertDialog.BUTTON_POSITIVE).performClick();
      ShadowLooper.idleMainLooper();
      assertEquals(List.of(prepared.terms()), fixture.port.commits);
      assertEquals(List.of(STALE), fixture.outcomes);
      assertFalse(shown.isShowing());
    }
  }

  @Test public void backBackgroundAndWindowLossCloseWithoutConsent() {
    try (Fixture fixture = new Fixture(AUTHORIZE)) {
      AlertDialog shown = fixture.show(fixture.exact());
      shown.cancel();
      fixture.assertNoConsent(DISMISSED);
    }
    try (Fixture fixture = new Fixture(AUTHORIZE)) {
      AlertDialog shown = fixture.show(fixture.exact());
      fixture.activity.pause();
      assertFalse(shown.isShowing());
      shown.getButton(AlertDialog.BUTTON_POSITIVE).performClick();
      fixture.assertNoConsent(DISMISSED);
    }
    try (Fixture fixture = new Fixture(AUTHORIZE)) {
      AlertDialog shown = fixture.show(fixture.exact());
      ShadowLooper.idleMainLooper(200, TimeUnit.MILLISECONDS);
      focus(shown, false);
      ShadowLooper.idleMainLooper(200, TimeUnit.MILLISECONDS);
      assertFalse(shown.isShowing());
      fixture.assertNoConsent(DISMISSED);
    }
  }

  @Test public void aDifferentDestinationExpiredPreviewOrRetiredOwnerCannotSubmit() {
    try (Fixture fixture = new Fixture(AUTHORIZE)) {
      var prepared = fixture.exact();
      fixture.port.preview.complete(new NativeMessagesReviewDialog.Prepared(prepared.terms(),
        new NativeMessagesReviewDialog.Display("Nightly recap", "0 22 * * *", ZoneId.of("America/New_York"), "other", "Other chat")));
      fixture.assertNoConsent(STALE);
    }
    try (Fixture fixture = new Fixture(AUTHORIZE)) {
      AlertDialog shown = fixture.show(fixture.exact());
      ShadowLooper.idleMainLooper(31, TimeUnit.SECONDS);
      assertFalse(shown.isShowing());
      fixture.assertNoConsent(STALE);
    }
    try (Fixture fixture = new Fixture(AUTHORIZE)) {
      AlertDialog shown = fixture.show(fixture.exact());
      fixture.port.loseOwnerAtCommit = true;
      shown.getButton(AlertDialog.BUTTON_POSITIVE).performClick();
      fixture.assertNoConsent(STALE);
    }
  }

  @Test public void anUnavailablePreviewAndAnUnconfirmedReceiptCannotReportApproval() {
    try (Fixture fixture = new Fixture(AUTHORIZE)) {
      fixture.port.preview.complete(NativeMessagesReviewDialog.PreviewFailure.UNAVAILABLE);
      fixture.assertNoConsent(UNAVAILABLE);
    }
    try (Fixture fixture = new Fixture(AUTHORIZE)) {
      AlertDialog shown = fixture.show(fixture.exact());
      fixture.port.consume = false;
      fixture.port.receipt.complete(AUTHORIZED);
      shown.getButton(AlertDialog.BUTTON_POSITIVE).performClick();
      fixture.assertNoConsent(UNAVAILABLE);
    }
    try (Fixture fixture = new Fixture(AUTHORIZE)) {
      AlertDialog shown = fixture.show(fixture.exact());
      fixture.port.receipt.complete(REVOKED);
      shown.getButton(AlertDialog.BUTTON_POSITIVE).performClick();
      ShadowLooper.idleMainLooper();
      assertEquals(1, fixture.port.commits.size());
      assertEquals(List.of(UNAVAILABLE), fixture.outcomes);
    }
    try (Fixture fixture = new Fixture(AUTHORIZE)) {
      AlertDialog shown = fixture.show(fixture.exact());
      shown.getButton(AlertDialog.BUTTON_POSITIVE).performClick();
      ShadowLooper.idleMainLooper(31, TimeUnit.SECONDS);
      fixture.port.receipt.complete(AUTHORIZED);
      ShadowLooper.idleMainLooper();
      assertEquals(1, fixture.port.commits.size());
      assertEquals(List.of(UNAVAILABLE), fixture.outcomes);
    }
    try (Fixture fixture = new Fixture(AUTHORIZE)) {
      AlertDialog shown = fixture.show(fixture.exact());
      shown.getButton(AlertDialog.BUTTON_POSITIVE).performClick();
      fixture.port.current = false;
      fixture.port.receipt.complete(AUTHORIZED);
      ShadowLooper.idleMainLooper();
      assertEquals(1, fixture.port.commits.size());
      assertEquals(List.of(UNAVAILABLE), fixture.outcomes);
    }
  }

  private static void focus(AlertDialog shown, boolean focused) {
    ShadowViewRootImpl root = Shadow.extract(ReflectionHelpers.callInstanceMethod(shown.getWindow().getDecorView(), "getViewRootImpl"));
    root.callWindowFocusChanged(focused);
    ShadowLooper.idleMainLooper();
  }

  private static void await(BooleanSupplier state) throws InterruptedException {
    for (int attempt = 0; attempt < 200 && !state.getAsBoolean(); attempt++) {
      ShadowLooper.idleMainLooper();
      Thread.sleep(5);
    }
    assertTrue(state.getAsBoolean());
  }

  private record WireCall(String path, JSONObject body) {}

  private static final class ConnectedFixture implements AutoCloseable {
    static final String ENROLLMENT = "d9559e46-ff1c-4b3a-ae26-ac8e6ec260e0";
    final List<WireCall> calls = new CopyOnWriteArrayList<>();
    final ActivityController<Activity> activity = Robolectric.buildActivity(Activity.class).setup().windowFocusChanged(true);
    final List<AgentService.ScheduledMessagesReviewResult> outcomes = new ArrayList<>();
    final AtomicReference<AgentCredentials.Active> active = new AtomicReference<>(
      new AgentCredentials.Active(4, "fixture-credential", System.currentTimeMillis() + 300_000,
        new AgentCredentials.Account("owner", "org"), 2));
    final AgentChannel channel = new AgentChannel(new ChannelPolicy(), new AgentSocketClient(ignored -> new AgentSocketClient.Link() {
      private final ByteArrayOutputStream sent = new ByteArrayOutputStream();
      @Override public OutputStream output() { return sent; }
      @Override public InputStream input() throws IOException {
        try {
          JSONObject request = new JSONObject(sent.toString(StandardCharsets.UTF_8));
          JSONObject payload = request.getJSONObject("payload");
          String path = payload.getString("path");
          JSONObject body = new JSONObject(new String(Base64.getDecoder().decode(payload.getString("bodyBase64")), StandardCharsets.UTF_8));
          calls.add(new WireCall(path, body));
          JSONObject answer = path.equals(NativeMessagesReviewConnection.PREPARE)
            ? new JSONObject().put("terms", new JSONObject(body.getJSONObject("terms").toString())
                .put("enrollmentId", ENROLLMENT).put("digest", "b".repeat(64)))
              .put("display", new JSONObject().put("workflowName", "Nightly recap").put("cronExpression", "0 22 * * *")
                .put("timeZone", "America/New_York").put("conversation", new JSONObject().put("id", "origin-chat").put("title", "Ask Alpha"))
                .put("source", "sent-and-received-phone-sms-and-mms").put("window", "local-midnight-to-scheduled-time")
                .put("processing", "configured-ai-writes-recap-from-message-text").put("delivery", "originating-conversation"))
            : new JSONObject().put("status", "granted");
          String encoded = Base64.getEncoder().encodeToString(answer.toString().getBytes(StandardCharsets.UTF_8));
          JSONObject result = new JSONObject().put("status", 200).put("bodyBase64", encoded);
          return new ByteArrayInputStream((new JSONObject().put("id", request.getString("id")).put("ok", true).put("result", result)
            + "\n").getBytes(StandardCharsets.UTF_8));
        } catch (JSONException malformed) {
          throw new IOException(malformed);
        }
      }
      @Override public void close() {}
    }, System::nanoTime));
    final NativeMessagesReview.Preparation request = new NativeMessagesReview.Preparation("phone", "recap", 7,
      "origin-chat", AUTHORIZE, System.currentTimeMillis() + 86_400_000, UUID.randomUUID(), System.currentTimeMillis() + 30_000);
    final LaunchFrame.MessagesSigner signer = LaunchFrame.first("current-child-token", 4, null, "sealed")
      .withNativeMessagesReviews(active.get()).messagesSigner();

    ConnectedFixture() {
      assertTrue(channel.policy().loadRouteTable(ChannelPolicy.CallerKind.NATIVE,
        "[{\"method\":\"POST\",\"path\":\"" + NativeMessagesReviewConnection.PREPARE + "\"},"
          + "{\"method\":\"POST\",\"path\":\"" + NativeMessagesReviewConnection.COMMIT + "\"}]"));
      assertTrue(channel.open(4, "current-child-token", Path.of("resident.sock")));
      new NativeMessagesReviewDialog().present(activity.get(), request,
        new NativeMessagesReviewConnection(signer, () -> true, active::get, channel, Runnable::run), outcomes::add);
    }

    AlertDialog show() throws InterruptedException {
      await(() -> ShadowAlertDialog.getLatestAlertDialog() != null && ShadowAlertDialog.getLatestAlertDialog().isShowing());
      AlertDialog shown = ShadowAlertDialog.getLatestAlertDialog();
      focus(shown, true);
      return shown;
    }

    @Override public void close() {
      signer.retire();
      channel.retire(channel.policy().servingEpoch());
      activity.get().finish();
      ShadowLooper.idleMainLooper();
    }
  }

  private static final class Fixture implements AutoCloseable {
    final ActivityController<Activity> activity = Robolectric.buildActivity(Activity.class).setup().windowFocusChanged(true);
    final List<AgentService.ScheduledMessagesReviewResult> outcomes = new ArrayList<>();
    final TestPort port = new TestPort();
    final NativeMessagesReview.Preparation request;
    final long grantExpiry = System.currentTimeMillis() + TimeUnit.DAYS.toMillis(7);

    Fixture(AgentService.ScheduledMessagesReviewDecision decision) {
      request = new NativeMessagesReview.Preparation("phone", "recap", 7, "origin-chat", decision,
        decision == AUTHORIZE ? grantExpiry : 0, UUID.randomUUID(), System.currentTimeMillis() + 30_000);
      new NativeMessagesReviewDialog().present(activity.get(), request, port, outcomes::add);
      ShadowLooper.idleMainLooper();
    }

    NativeMessagesReviewDialog.Prepared exact() {
      return new NativeMessagesReviewDialog.Prepared(new NativeMessagesReview("phone", "enrollment", "recap", 7,
        "origin-chat", "b".repeat(64), request.decision(), grantExpiry, request.id(), request.expiresAt()),
        new NativeMessagesReviewDialog.Display("Nightly recap", "0 22 * * *", ZoneId.of("America/New_York"), "origin-chat", "Ask Alpha"));
    }

    AlertDialog show(NativeMessagesReviewDialog.Prepared prepared) {
      port.preview.complete(prepared);
      ShadowLooper.idleMainLooper();
      AlertDialog shown = ShadowAlertDialog.getLatestAlertDialog();
      assertNotNull(shown);
      assertTrue(shown.isShowing());
      focus(shown, true);
      return shown;
    }

    void assertNoConsent(AgentService.ScheduledMessagesReviewResult outcome) {
      ShadowLooper.idleMainLooper();
      assertEquals(List.of(outcome), outcomes);
      assertTrue(port.commits.isEmpty());
    }

    @Override public void close() { activity.get().finish(); ShadowLooper.idleMainLooper(); }
  }

  private static final class TestPort implements NativeMessagesReviewDialog.Port {
    final CompletableFuture<NativeMessagesReviewDialog.Preview> preview = new CompletableFuture<>();
    final CompletableFuture<AgentService.ScheduledMessagesReviewResult> receipt = new CompletableFuture<>();
    final List<NativeMessagesReview> commits = new ArrayList<>();
    boolean current = true, consume = true, loseOwnerAtCommit;

    @Override public boolean current() { return current; }
    @Override public CompletionStage<NativeMessagesReviewDialog.Preview> prepare(NativeMessagesReview.Preparation review) { return preview; }

    @Override public CompletionStage<AgentService.ScheduledMessagesReviewResult> commit(NativeMessagesReviewDialog.Consent consent) {
      if (consume) {
        if (loseOwnerAtCommit) current = false;
        var confirmed = consent.take();
        if (confirmed != null) commits.add(confirmed);
        assertNull(consent.take());
      }
      return receipt;
    }
  }
}
