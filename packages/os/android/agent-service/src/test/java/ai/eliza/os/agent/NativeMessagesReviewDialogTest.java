// spec/agent/schedule/triggers.md, "A scheduled Messages source needs the owner's current review of the exact occurrence"
package ai.eliza.os.agent;

import static ai.eliza.os.agent.NativeMessagesReview.Decision.AUTHORIZE;
import static ai.eliza.os.agent.NativeMessagesReview.Decision.REVOKE;
import static ai.eliza.os.agent.NativeMessagesReviewDialog.Result.AUTHORIZED;
import static ai.eliza.os.agent.NativeMessagesReviewDialog.Result.DISMISSED;
import static ai.eliza.os.agent.NativeMessagesReviewDialog.Result.REVOKED;
import static ai.eliza.os.agent.NativeMessagesReviewDialog.Result.STALE;
import static ai.eliza.os.agent.NativeMessagesReviewDialog.Result.UNAVAILABLE;
import static org.junit.Assert.*;

import android.app.Activity;
import android.app.AlertDialog;
import android.view.WindowManager;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.TimeUnit;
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

  private static final class Fixture implements AutoCloseable {
    final ActivityController<Activity> activity = Robolectric.buildActivity(Activity.class).setup().windowFocusChanged(true);
    final List<NativeMessagesReviewDialog.Result> outcomes = new ArrayList<>();
    final TestPort port = new TestPort();
    final NativeMessagesReview.Preparation request;
    final long grantExpiry = System.currentTimeMillis() + TimeUnit.DAYS.toMillis(7);

    Fixture(NativeMessagesReview.Decision decision) {
      request = new NativeMessagesReview.Preparation("phone", "enrollment", "recap", 7, "origin-chat", decision,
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

    void assertNoConsent(NativeMessagesReviewDialog.Result outcome) {
      ShadowLooper.idleMainLooper();
      assertEquals(List.of(outcome), outcomes);
      assertTrue(port.commits.isEmpty());
    }

    @Override public void close() { activity.get().finish(); ShadowLooper.idleMainLooper(); }
  }

  private static final class TestPort implements NativeMessagesReviewDialog.Port {
    final CompletableFuture<NativeMessagesReviewDialog.Preview> preview = new CompletableFuture<>();
    final CompletableFuture<NativeMessagesReviewDialog.Result> receipt = new CompletableFuture<>();
    final List<NativeMessagesReview> commits = new ArrayList<>();
    boolean current = true, consume = true, loseOwnerAtCommit;

    @Override public boolean current() { return current; }
    @Override public CompletionStage<NativeMessagesReviewDialog.Preview> prepare(NativeMessagesReview.Preparation review) { return preview; }

    @Override public CompletionStage<NativeMessagesReviewDialog.Result> commit(NativeMessagesReviewDialog.Consent consent) {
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
