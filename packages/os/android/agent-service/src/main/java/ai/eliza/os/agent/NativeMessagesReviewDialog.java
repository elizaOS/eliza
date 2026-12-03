// spec/agent/schedule/triggers.md, "A scheduled Messages source needs the owner's current review of the exact occurrence"
package ai.eliza.os.agent;

import ai.eliza.os.agent.AgentService.ScheduledMessagesReviewDecision;
import ai.eliza.os.agent.AgentService.ScheduledMessagesReviewResult;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.Application;
import android.app.KeyguardManager;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.MotionEvent;
import android.view.WindowManager;
import java.time.Instant;
import java.time.LocalTime;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.time.format.FormatStyle;
import java.util.concurrent.CompletionStage;
import java.util.function.Consumer;
import java.util.regex.Pattern;

final class NativeMessagesReviewDialog {
  sealed interface Preview permits Prepared, PreviewFailure {}
  enum PreviewFailure implements Preview { STALE, UNAVAILABLE }

  record Display(String workflowName, String cron, ZoneId zone, String conversationId, String conversationTitle) {}

  record Prepared(NativeMessagesReview terms, Display display) implements Preview {
    boolean matches(NativeMessagesReview.Preparation request) {
      return terms.id().equals(request.id()) && terms.expiresAt() == request.expiresAt()
        && terms.decision() == request.decision() && terms.deviceId().equals(request.deviceId())
        && terms.triggerId().equals(request.triggerId())
        && terms.revision() == request.revision() && terms.conversationId().equals(request.conversationId())
        && terms.conversationId().equals(display.conversationId())
        && (terms.decision() == ScheduledMessagesReviewDecision.REVOKE || terms.grantExpiresAt() == request.grantExpiresAt());
    }
  }

  interface Port {
    boolean current();
    CompletionStage<Preview> prepare(NativeMessagesReview.Preparation review);
    CompletionStage<ScheduledMessagesReviewResult> commit(Consent consent);
  }

  static final class Consent {
    private final Attempt attempt;
    private final NativeMessagesReview terms;

    private Consent(Attempt attempt, NativeMessagesReview terms) {
      this.attempt = attempt;
      this.terms = terms;
    }

    NativeMessagesReview take() {
      if (Looper.myLooper() != Looper.getMainLooper() || !attempt.confirmable()) return null;
      attempt.stage = Stage.SUBMITTED;
      return terms;
    }
  }

  private enum Stage { PREPARING, PRESENTING, CONFIRMING, SUBMITTED }
  private static final long POLL_MILLIS = 200;
  private static final long RECEIPT_TIMEOUT_MILLIS = 30_000;
  private static final Pattern DAILY_CRON = Pattern.compile("([0-9]{1,2}) ([0-9]{1,2}) \\* \\* \\*");
  private static final Pattern INLINE_UNSAFE = Pattern.compile("[\\p{Cc}\\p{Zl}\\p{Zp}\\u061c\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]");
  private final Handler main = new Handler(Looper.getMainLooper());
  private Attempt active;

  void present(Activity activity, NativeMessagesReview.Preparation request, Port port, Consumer<ScheduledMessagesReviewResult> completion) {
    main.post(() -> {
      long now = System.currentTimeMillis();
      if (active != null || !unlocked(activity) || !activity.hasWindowFocus()) {
        completion.accept(ScheduledMessagesReviewResult.DISMISSED);
      } else if (!request.fresh(now) || !current(port)) {
        completion.accept(ScheduledMessagesReviewResult.STALE);
      } else {
        active = new Attempt(activity, request, port, completion, SystemClock.elapsedRealtime() + request.expiresAt() - now);
        active.start();
      }
    });
  }

  private static boolean unlocked(Activity activity) {
    if (activity == null || activity.isFinishing() || activity.isDestroyed()) return false;
    KeyguardManager lock = activity.getSystemService(KeyguardManager.class);
    return lock != null && !lock.isDeviceLocked();
  }

  private static boolean current(Port port) {
    try { return port.current(); }
    catch (RuntimeException unreadable) { return false; }
  }

  private static String inline(String value) { return INLINE_UNSAFE.matcher(value).replaceAll(" "); }

  private static String message(Activity activity, Prepared prepared) {
    Display display = prepared.display();
    var daily = DAILY_CRON.matcher(display.cron());
    var locale = activity.getResources().getConfiguration().getLocales().get(0);
    String schedule = activity.getString(R.string.eliza_messages_review_cron, inline(display.cron()));
    if (daily.matches()) {
      int hour = Integer.parseInt(daily.group(2)), minute = Integer.parseInt(daily.group(1));
      if (hour < 24 && minute < 60)
        schedule = activity.getString(R.string.eliza_messages_review_daily,
          DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).withLocale(locale).format(LocalTime.of(hour, minute)));
    }
    var expiresAt = Instant.ofEpochMilli(prepared.terms().grantExpiresAt()).atZone(display.zone());
    String expiry = DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.SHORT).withLocale(locale)
      .format(expiresAt) + " " + expiresAt.getOffset().getId();
    int details = prepared.terms().decision() == ScheduledMessagesReviewDecision.REVOKE
      ? R.string.eliza_messages_review_revoke_details : R.string.eliza_messages_review_approve_details;
    return activity.getString(details, inline(display.workflowName()), schedule, display.zone().getId(),
      inline(display.conversationTitle()), display.conversationId(), expiry);
  }

  private final class Attempt implements Application.ActivityLifecycleCallbacks {
    private final Activity activity;
    private final NativeMessagesReview.Preparation request;
    private final Port port;
    private final Consumer<ScheduledMessagesReviewResult> completion;
    private final long deadline;
    private final Runnable watch = this::checkVisibility;
    private final Runnable receiptDeadline = () -> finish(ScheduledMessagesReviewResult.UNAVAILABLE);
    private AlertDialog dialog;
    private Stage stage = Stage.PREPARING;
    private boolean hadFocus;

    Attempt(Activity activity, NativeMessagesReview.Preparation request, Port port, Consumer<ScheduledMessagesReviewResult> completion, long deadline) {
      this.activity = activity;
      this.request = request;
      this.port = port;
      this.completion = completion;
      this.deadline = deadline;
    }

    void start() {
      activity.getApplication().registerActivityLifecycleCallbacks(this);
      main.postDelayed(watch, POLL_MILLIS);
      try {
        port.prepare(request).whenComplete((preview, failure) ->
          main.post(() -> show(failure == null ? preview : PreviewFailure.UNAVAILABLE)));
      } catch (RuntimeException unavailable) {
        finish(ScheduledMessagesReviewResult.UNAVAILABLE);
      }
    }

    private boolean fresh() {
      return SystemClock.elapsedRealtime() < deadline && request.fresh(System.currentTimeMillis()) && current(port);
    }

    private void show(Preview preview) {
      if (active != this || stage != Stage.PREPARING) return;
      if (!unlocked(activity) || !activity.hasWindowFocus()) { finish(ScheduledMessagesReviewResult.DISMISSED); return; }
      if (preview == PreviewFailure.STALE || !fresh()) { finish(ScheduledMessagesReviewResult.STALE); return; }
      if (!(preview instanceof Prepared prepared)) { finish(ScheduledMessagesReviewResult.UNAVAILABLE); return; }
      try {
        if (!prepared.matches(request)) { finish(ScheduledMessagesReviewResult.STALE); return; }
        boolean revoke = prepared.terms().decision() == ScheduledMessagesReviewDecision.REVOKE;
        dialog = new AlertDialog.Builder(activity)
          .setTitle(revoke ? R.string.eliza_messages_review_revoke_title : R.string.eliza_messages_review_approve_title)
          .setMessage(message(activity, prepared))
          .setNegativeButton(android.R.string.cancel, null)
          .setPositiveButton(revoke ? R.string.eliza_messages_review_revoke : R.string.eliza_messages_review_approve, null)
          .create();
        dialog.setOwnerActivity(activity);
        dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        dialog.setOnDismissListener(ignored -> finish(ScheduledMessagesReviewResult.DISMISSED));
        dialog.show();
        stage = Stage.PRESENTING;
        hadFocus = focused();
        var positive = dialog.getButton(AlertDialog.BUTTON_POSITIVE);
        positive.setFilterTouchesWhenObscured(true);
        positive.setOnTouchListener((view, touch) -> {
          if ((touch.getFlags() & MotionEvent.FLAG_WINDOW_IS_PARTIALLY_OBSCURED) == 0) return false;
          finish(ScheduledMessagesReviewResult.DISMISSED);
          return true;
        });
        positive.setOnClickListener(ignored -> press(prepared));
      } catch (RuntimeException unavailable) {
        finish(ScheduledMessagesReviewResult.UNAVAILABLE);
      }
    }

    private boolean focused() {
      return dialog == null ? activity.hasWindowFocus() : dialog.getWindow().getDecorView().hasWindowFocus();
    }

    private void checkVisibility() {
      if (!fresh()) { finish(ScheduledMessagesReviewResult.STALE); return; }
      boolean focused = focused();
      if (!unlocked(activity) || (!focused && (dialog == null || hadFocus))) { finish(ScheduledMessagesReviewResult.DISMISSED); return; }
      hadFocus |= focused && dialog != null;
      main.postDelayed(watch, POLL_MILLIS);
    }

    private boolean confirmable() {
      return active == this && stage == Stage.CONFIRMING && unlocked(activity) && focused() && fresh();
    }

    private void press(Prepared prepared) {
      if (active != this || stage != Stage.PRESENTING) return;
      stage = Stage.CONFIRMING;
      if (!confirmable()) { finish(fresh() ? ScheduledMessagesReviewResult.DISMISSED : ScheduledMessagesReviewResult.STALE); return; }
      Consent consent = new Consent(this, prepared.terms());
      try {
        var receipt = port.commit(consent);
        if (stage != Stage.SUBMITTED) {
          var refused = receipt.toCompletableFuture().getNow(ScheduledMessagesReviewResult.UNAVAILABLE);
          finish(!fresh() || refused == ScheduledMessagesReviewResult.STALE
            ? ScheduledMessagesReviewResult.STALE : ScheduledMessagesReviewResult.UNAVAILABLE);
          return;
        }
        hide();
        main.postDelayed(receiptDeadline, RECEIPT_TIMEOUT_MILLIS);
        ScheduledMessagesReviewResult expected = prepared.terms().decision() == ScheduledMessagesReviewDecision.REVOKE ? ScheduledMessagesReviewResult.REVOKED : ScheduledMessagesReviewResult.AUTHORIZED;
        receipt.whenComplete((result, failure) -> main.post(() -> {
          finish(failure == null && current(port) && (result == expected || result == ScheduledMessagesReviewResult.STALE) ? result : ScheduledMessagesReviewResult.UNAVAILABLE);
        }));
      } catch (RuntimeException unavailable) {
        finish(ScheduledMessagesReviewResult.UNAVAILABLE);
      }
    }

    private void hide() {
      main.removeCallbacks(watch);
      if (dialog != null) {
        dialog.setOnDismissListener(null);
        dialog.dismiss();
        dialog = null;
      }
    }

    private void finish(ScheduledMessagesReviewResult result) {
      if (active != this) return;
      active = null;
      hide();
      main.removeCallbacks(receiptDeadline);
      activity.getApplication().unregisterActivityLifecycleCallbacks(this);
      completion.accept(result);
    }

    @Override public void onActivityPaused(Activity paused) { if (paused == activity && stage != Stage.SUBMITTED) finish(ScheduledMessagesReviewResult.DISMISSED); }
    @Override public void onActivityDestroyed(Activity destroyed) { if (destroyed == activity && stage != Stage.SUBMITTED) finish(ScheduledMessagesReviewResult.DISMISSED); }
    @Override public void onActivityCreated(Activity owner, Bundle state) {}
    @Override public void onActivityStarted(Activity owner) {}
    @Override public void onActivityResumed(Activity owner) {}
    @Override public void onActivityStopped(Activity owner) {}
    @Override public void onActivitySaveInstanceState(Activity owner, Bundle state) {}
  }
}
