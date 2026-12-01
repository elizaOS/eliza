// spec/os/agentService/channel.md, "A call is refused before any I/O unless the agent is serving, its id is free and its list admits it"; spec/wallet/custody.md, "A native owner can recover an exact durable import result"
package ai.eliza.os.agent;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.Application;
import android.app.KeyguardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Typeface;
import android.hardware.biometrics.BiometricManager;
import android.hardware.biometrics.BiometricPrompt;
import android.os.Build;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.InputFilter;
import android.text.InputType;
import android.text.method.PasswordTransformationMethod;
import android.view.ContextThemeWrapper;
import android.view.View;
import android.view.ViewTreeObserver;
import android.view.WindowManager;
import android.view.contentcapture.ContentCaptureManager;
import android.view.inputmethod.EditorInfo;
import android.widget.EditText;
import android.widget.ScrollView;
import android.widget.TextView;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.ActivityResultRegistryOwner;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.lifecycle.Lifecycle;
import androidx.lifecycle.LifecycleOwner;
import java.util.UUID;
import java.util.function.BiFunction;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;

public final class WalletKeyDialog {
  public record ImportResult(String kind, String family, String address) {}

  private enum Stage { WAITING_FOR_RESIDENT, AUTHENTICATING, WAITING_FOR_FOREGROUND, AUTHORIZED }

  private static final long AUTHENTICATION_TIMEOUT = 120_000;
  private static final long VISIBLE_MILLIS = 30_000;
  private final Handler main = new Handler(Looper.getMainLooper());
  private Attempt active;

  public void reveal(Activity activity, String family, String address, Consumer<String> answer) {
    WalletExportRequest.Target target = WalletExportRequest.Target.parse(family, address);
    if (target == null) { answer.accept("unavailable"); return; }
    begin(activity, AgentService::walletExportAllowed,
      (lock, owner) -> new ExportAttempt(activity, lock, target, owner, answer), () -> answer.accept("unavailable"));
  }

  public void importKey(Activity activity, String family, Consumer<ImportResult> answer) {
    WalletExportRequest.Family selected = WalletExportRequest.Family.parse(family);
    if (selected == null) { answer.accept(new ImportResult("unavailable", null, null)); return; }
    begin(activity, AgentService::walletImportAllowed,
      (lock, owner) -> new ImportAttempt(activity, lock, selected, owner, answer),
      () -> answer.accept(new ImportResult("unavailable", null, null)));
  }

  private void begin(Activity activity, BooleanSupplier routeAllowed,
      BiFunction<KeyguardManager, WalletExportRequest.Owner, Attempt> attempt, Runnable unavailable) {
    if (activity == null) { unavailable.run(); return; }
    main.post(() -> {
      WalletExportRequest.Owner owner = AgentService.walletOwner();
      KeyguardManager lock = activity.getSystemService(KeyguardManager.class);
      if (active != null || owner == null || lock == null || !lock.isDeviceSecure() || lock.isDeviceLocked()
          || !foreground(activity) || !activity.hasWindowFocus() || !routeAllowed.getAsBoolean()
          || !AgentService.verifiedWalletOwner(owner)) {
        unavailable.run();
        return;
      }
      active = attempt.apply(lock, owner);
      active.start();
    });
  }

  public void retire() { main.post(() -> { if (active != null) active.close("cancelled"); }); }

  private static boolean foreground(Activity activity) {
    return !activity.isFinishing() && !activity.isDestroyed() && activity instanceof LifecycleOwner owner
      && owner.getLifecycle().getCurrentState().isAtLeast(Lifecycle.State.RESUMED);
  }

  private static Context protectedViewContext(Activity activity) {
    if (Build.VERSION.SDK_INT >= 30) return activity;
    String captureService = activity.getSystemServiceName(ContentCaptureManager.class);
    return new ContextThemeWrapper(activity, activity.getTheme()) {
      @Override public Object getSystemService(String name) {
        return name.equals(captureService) ? null : super.getSystemService(name);
      }
    };
  }

  private static void protect(View value) {
    value.setFilterTouchesWhenObscured(true);
    value.setSaveEnabled(false);
    value.setSaveFromParentEnabled(false);
    value.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
    value.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
    if (Build.VERSION.SDK_INT >= 30) value.setImportantForContentCapture(View.IMPORTANT_FOR_CONTENT_CAPTURE_NO);
  }

  private abstract class Attempt implements Application.ActivityLifecycleCallbacks {
    final Activity activity;
    WalletExportRequest.Owner owner;
    final KeyguardManager lock;
    private final long authenticateBefore;
    private final CancellationSignal cancellation = new CancellationSignal();
    private final Runnable deadline = () -> close("cancelled");
    private final Runnable watch = this::watch;
    private final ViewTreeObserver.OnWindowFocusChangeListener focus = focused -> { if (focused) refreshOwner(); };
    private Stage stage;
    private AutoCloseable observation;
    private ActivityResultLauncher<Intent> deviceCredential;
    private AlertDialog dialog;
    private long visibleUntil;
    private boolean wasFocused;

    Attempt(Activity activity, KeyguardManager lock, WalletExportRequest.Owner owner) {
      this(activity, lock, owner, Stage.AUTHENTICATING, SystemClock.elapsedRealtime() + AUTHENTICATION_TIMEOUT);
    }

    Attempt(Activity activity, KeyguardManager lock, WalletExportRequest.Owner owner, Stage stage, long authenticateBefore) {
      this.activity = activity; this.lock = lock; this.owner = owner;
      this.stage = stage;
      this.authenticateBefore = authenticateBefore;
    }

    abstract String title();
    abstract String detail();
    abstract void authorized();
    abstract void clearProtectedValues();
    abstract void answer(String kind);

    private void start() {
      activity.getApplication().registerActivityLifecycleCallbacks(this);
      observation = AgentService.observe(() -> main.post(this::refreshOwner));
      main.postDelayed(deadline, Math.max(0, authenticateBefore - SystemClock.elapsedRealtime()));
      if (stage == Stage.WAITING_FOR_RESIDENT) {
        activity.getWindow().getDecorView().getViewTreeObserver().addOnWindowFocusChangeListener(focus);
        refreshOwner();
      } else prompt();
    }

    private void refreshOwner() {
      if (!live()) return;
      if (stage != Stage.WAITING_FOR_RESIDENT) {
        if (!ownerCurrent()) ownerLost();
        return;
      }
      if (SystemClock.elapsedRealtime() >= authenticateBefore || !foreground(activity) || !lock.isDeviceSecure()
          || lock.isDeviceLocked()) {
        close("cancelled");
        return;
      }
      AgentService.WalletAccountStatus account = AgentService.walletAccountStatus(owner.account());
      if (account == AgentService.WalletAccountStatus.DENIED) { close("cancelled"); return; }
      if (account == AgentService.WalletAccountStatus.UNKNOWN) return;
      WalletExportRequest.Owner current = AgentService.walletOwner();
      if (current == null || current.epoch() <= owner.epoch()) return;
      if (!owner.account().equals(current.account()) || !AgentService.walletImportAllowed()) {
        close("cancelled");
        return;
      }
      if (!activity.hasWindowFocus() || !AgentService.verifiedWalletOwner(current)) return;
      stopWaitingForFocus();
      owner = current;
      stage = Stage.AUTHENTICATING;
      prompt();
    }

    void ownerLost() { close("cancelled"); }

    private void stopWaitingForFocus() {
      ViewTreeObserver observer = activity.getWindow().getDecorView().getViewTreeObserver();
      if (observer.isAlive()) observer.removeOnWindowFocusChangeListener(focus);
    }

    private void prompt() {
      try {
        if (Build.VERSION.SDK_INT < 30) {
          promptScreenLock(title(), detail());
          return;
        }
        BiometricPrompt.Builder prompt = new BiometricPrompt.Builder(activity)
          .setTitle(title()).setSubtitle(detail())
          .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG | BiometricManager.Authenticators.DEVICE_CREDENTIAL);
        prompt.build().authenticate(cancellation, activity.getMainExecutor(), new BiometricPrompt.AuthenticationCallback() {
          @Override public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) {
            authenticated();
          }

          @Override public void onAuthenticationError(int code, CharSequence message) {
            boolean cancelled = code == BiometricPrompt.BIOMETRIC_ERROR_CANCELED || code == BiometricPrompt.BIOMETRIC_ERROR_USER_CANCELED;
            close(cancelled ? "cancelled" : "unavailable");
          }
        });
      } catch (RuntimeException unavailable) {
        close("unavailable");
      }
    }

    private void promptScreenLock(String title, String detail) {
      Intent confirm = lock.createConfirmDeviceCredentialIntent(title, detail);
      if (confirm == null || !(activity instanceof ActivityResultRegistryOwner caller)) { close("unavailable"); return; }
      deviceCredential = caller.getActivityResultRegistry().register("eliza-wallet-" + UUID.randomUUID(),
        new ActivityResultContracts.StartActivityForResult(), result -> {
          if (result.getResultCode() == Activity.RESULT_OK) authenticated();
          else close("cancelled");
        });
      deviceCredential.launch(confirm);
    }

    private void authenticated() {
      if (active != this || stage != Stage.AUTHENTICATING) return;
      stage = Stage.WAITING_FOR_FOREGROUND;
      afterAuthentication();
    }

    final boolean ownerCurrent() { return owner.equals(AgentService.walletOwner()); }

    final boolean live() { return active == this; }

    final boolean entitled() { return live() && foreground(activity) && !lock.isDeviceLocked() && ownerCurrent(); }

    private void afterAuthentication() {
      if (!live() || stage != Stage.WAITING_FOR_FOREGROUND) return;
      if (!ownerCurrent() || activity.isFinishing() || activity.isDestroyed() || SystemClock.elapsedRealtime() >= authenticateBefore) {
        close("cancelled");
        return;
      }
      if (!foreground(activity)) return;
      if (!entitled() || !AgentService.verifiedWalletOwner(owner)) { close("cancelled"); return; }
      stage = Stage.AUTHORIZED;
      main.removeCallbacks(deadline);
      main.postDelayed(deadline, WalletExportRequest.EXPIRY_MILLIS);
      authorized();
    }

    final boolean present(AlertDialog next, long duration, boolean entry) {
      if (!entitled()) { close("cancelled"); return false; }
      try {
        hideDialog();
        dialog = next;
        dialog.setOwnerActivity(activity);
        dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        if (entry) dialog.getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_VISIBLE);
        dialog.setOnDismissListener(ignored -> close("cancelled"));
        dialog.show();
        for (int role : new int[] { AlertDialog.BUTTON_POSITIVE, AlertDialog.BUTTON_NEGATIVE }) {
          View button = dialog.getButton(role);
          if (button != null) button.setFilterTouchesWhenObscured(true);
        }
        visibleUntil = SystemClock.elapsedRealtime() + duration;
        wasFocused = false;
        main.removeCallbacks(deadline);
        main.removeCallbacks(watch);
        main.post(watch);
        return true;
      } catch (RuntimeException unavailable) {
        close("unavailable");
        return false;
      }
    }

    private void watch() {
      long remaining = visibleUntil - SystemClock.elapsedRealtime();
      boolean focused = dialog.getWindow().getDecorView().hasWindowFocus();
      if (remaining <= 0 || !entitled() || (wasFocused && !focused)) close("cancelled");
      else main.postDelayed(watch, Math.min(250, remaining));
      wasFocused |= focused;
    }

    private void hideDialog() {
      main.removeCallbacks(watch);
      if (dialog == null) return;
      dialog.setOnDismissListener(null);
      dialog.dismiss();
      dialog = null;
    }

    final long awaitImportResult() {
      hideDialog();
      main.removeCallbacks(deadline);
      main.postDelayed(deadline, AUTHENTICATION_TIMEOUT);
      return SystemClock.elapsedRealtime() + AUTHENTICATION_TIMEOUT;
    }

    final void replaceWith(Attempt next) {
      if (!dispose()) return;
      active = next;
      next.start();
    }

    final boolean dispose() {
      if (!live()) return false;
      active = null;
      main.removeCallbacks(deadline);
      if (stage == Stage.WAITING_FOR_RESIDENT) stopWaitingForFocus();
      cancellation.cancel();
      if (deviceCredential != null) deviceCredential.unregister();
      activity.getApplication().unregisterActivityLifecycleCallbacks(this);
      if (observation != null) try { observation.close(); } catch (Exception ignored) { }
      clearProtectedValues();
      hideDialog();
      return true;
    }

    final void close(String kind) { if (dispose()) answer(kind); }

    @Override public void onActivityResumed(Activity resumed) { if (resumed == activity) main.post(this::afterAuthentication); }
    @Override public void onActivityPaused(Activity paused) {
      if (paused == activity && stage != Stage.AUTHENTICATING && stage != Stage.WAITING_FOR_FOREGROUND) close("cancelled");
    }
    @Override public void onActivityStopped(Activity stopped) {
      if (stopped == activity && (activity.isFinishing() || stage == Stage.AUTHORIZED)) close("cancelled");
    }
    @Override public void onActivityDestroyed(Activity destroyed) { if (destroyed == activity) close("cancelled"); }
    @Override public void onActivityCreated(Activity created, Bundle state) {}
    @Override public void onActivityStarted(Activity started) {}
    @Override public void onActivitySaveInstanceState(Activity saved, Bundle state) {}
  }

  private final class ExportAttempt extends Attempt {
    private final WalletExportRequest.Target target;
    private final Consumer<String> completion;
    private TextView value;
    private boolean shown;

    ExportAttempt(Activity activity, KeyguardManager lock, WalletExportRequest.Target target,
        WalletExportRequest.Owner owner, Consumer<String> completion) {
      super(activity, lock, owner);
      this.target = target; this.completion = completion;
    }

    @Override String title() { return activity.getString(R.string.eliza_wallet_export_prompt); }
    @Override String detail() {
      return activity.getString(R.string.eliza_wallet_export_target, target.family().label, target.address());
    }

    @Override void authorized() {
      AgentService.exportWallet(owner, target).whenComplete((secret, failed) -> main.post(() -> {
        if (!live()) return;
        if (!entitled() || !AgentService.verifiedWalletOwner(owner)) { close("cancelled"); return; }
        if (failed != null || secret == null) { close("unavailable"); return; }
        Context context = protectedViewContext(activity);
        value = new TextView(context);
        value.setTypeface(Typeface.MONOSPACE);
        value.setTextIsSelectable(false);
        protect(value);
        value.setText(secret);
        int padding = Math.round(24 * activity.getResources().getDisplayMetrics().density);
        value.setPadding(padding, padding, padding, padding);
        ScrollView values = new ScrollView(context);
        values.addView(value);
        shown = present(new AlertDialog.Builder(context).setTitle(R.string.eliza_wallet_export_title)
          .setView(values).setPositiveButton(R.string.eliza_wallet_export_hide, null).create(), VISIBLE_MILLIS, false);
      }));
    }

    @Override void clearProtectedValues() { if (value != null) value.setText(""); }
    @Override void answer(String kind) { completion.accept(shown ? "shown" : kind); }
  }

  private final class ImportAttempt extends Attempt {
    private final WalletExportRequest.Family family;
    private final Consumer<ImportResult> completion;
    private EditText input;
    private WalletImportRequest.Preview preview;
    private long recoverBefore;

    ImportAttempt(Activity activity, KeyguardManager lock, WalletExportRequest.Family family,
        WalletExportRequest.Owner owner, Consumer<ImportResult> completion) {
      super(activity, lock, owner);
      this.family = family; this.completion = completion;
    }

    @Override String title() { return activity.getString(R.string.eliza_wallet_import_prompt); }
    @Override String detail() { return activity.getString(R.string.eliza_wallet_import_target, family.label); }

    @Override void authorized() {
      Context context = protectedViewContext(activity);
      input = new EditText(context) {
        @Override public boolean onTextContextMenuItem(int action) {
          if (action == android.R.id.cut || action == android.R.id.copy || action == android.R.id.shareText) return false;
          return super.onTextContextMenuItem(action);
        }
      };
      protect(input);
      input.setFilters(new InputFilter[] { new InputFilter.LengthFilter(WalletImportRequest.KEY_LIMIT) });
      input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD
        | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
      input.setTransformationMethod(PasswordTransformationMethod.getInstance());
      input.setImeOptions(EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING | EditorInfo.IME_FLAG_NO_EXTRACT_UI);
      input.setHint(R.string.eliza_wallet_import_hint);
      AlertDialog entry = new AlertDialog.Builder(context).setTitle(title()).setView(input)
        .setNegativeButton(android.R.string.cancel, null).setPositiveButton(R.string.eliza_wallet_import_preview, null).create();
      if (present(entry, AUTHENTICATION_TIMEOUT, true)) {
        input.requestFocus();
        entry.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(ignored -> preview(entry));
      }
    }

    private void preview(AlertDialog entry) {
      if (!entitled() || !AgentService.verifiedWalletOwner(owner)) { close("cancelled"); return; }
      String secret = input.getText().toString();
      if (secret.trim().isEmpty() || !secret.matches("[\\x20-\\x7e\\r\\n\\t]{1," + WalletImportRequest.KEY_LIMIT + "}")) {
        input.setError(activity.getString(R.string.eliza_wallet_import_invalid));
        return;
      }
      input.getText().clear();
      input.setEnabled(false);
      entry.getButton(AlertDialog.BUTTON_POSITIVE).setEnabled(false);
      AgentService.previewWalletImport(owner, family, secret).whenComplete((checked, failed) -> main.post(() -> {
        if (!live() || !entitled() || !AgentService.verifiedWalletOwner(owner)) {
          if (checked != null) AgentService.finishWalletImport(owner, checked, WalletImportRequest.Action.CANCEL);
          close("cancelled");
          return;
        }
        if (failed != null || checked == null) {
          input.setEnabled(true);
          entry.getButton(AlertDialog.BUTTON_POSITIVE).setEnabled(true);
          input.setError(activity.getString(R.string.eliza_wallet_import_invalid));
          return;
        }
        preview = checked;
        confirm(checked);
      }));
    }

    private void confirm(WalletImportRequest.Preview checked) {
      long remaining = checked.expiresAt() - System.currentTimeMillis();
      if (remaining <= 0) { close("cancelled"); return; }
      AlertDialog review = new AlertDialog.Builder(activity).setTitle(R.string.eliza_wallet_import_confirm)
        .setMessage(activity.getString(R.string.eliza_wallet_import_address, family.label, checked.target().address()))
        .setNegativeButton(android.R.string.cancel, null).setPositiveButton(R.string.eliza_wallet_import_save, null).create();
      if (present(review, Math.min(remaining, VISIBLE_MILLIS), false))
        review.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(ignored -> save(checked));
    }

    private void save(WalletImportRequest.Preview checked) {
      WalletExportRequest.Owner approved = owner;
      if (!entitled() || !AgentService.verifiedWalletOwner(approved)) { close("cancelled"); return; }
      if (recoverBefore != 0) return;
      recoverBefore = awaitImportResult();
      AgentService.finishWalletImport(approved, checked, WalletImportRequest.Action.COMMIT)
        .whenComplete((outcome, failed) -> main.post(() -> {
          if (!maySettle(checked)) return;
          if (outcome != null && outcome.isPresent()) { complete(outcome.get()); return; }
          AgentService.finishWalletImport(approved, checked, WalletImportRequest.Action.RECOVER)
            .whenComplete((read, unavailable) -> main.post(() -> {
              if (!maySettle(checked)) return;
              if (read == null) recover(checked);
              else read.ifPresentOrElse(this::complete, () -> close("unavailable"));
            }));
        }));
    }

    private boolean maySettle(WalletImportRequest.Preview checked) {
      if (!live()) return false;
      if (SystemClock.elapsedRealtime() >= recoverBefore) close("unavailable");
      else if (!ownerCurrent()) recover(checked);
      else if (entitled() && AgentService.verifiedWalletOwner(owner)) return true;
      else close("unavailable");
      return false;
    }

    private void complete(WalletImportRequest.Outcome outcome) {
      if (dispose()) completion.accept(importResult(outcome));
    }

    @Override void ownerLost() {
      if (recoverBefore != 0 && preview != null) recover(preview);
      else super.ownerLost();
    }

    private void recover(WalletImportRequest.Preview checked) {
      replaceWith(new RecoveryAttempt(activity, lock, owner, checked, recoverBefore, completion));
    }

    @Override void clearProtectedValues() {
      if (input != null) input.getText().clear();
      if (preview != null && recoverBefore == 0) AgentService.finishWalletImport(owner, preview, WalletImportRequest.Action.CANCEL);
      preview = null;
    }

    @Override void answer(String kind) {
      completion.accept(new ImportResult(recoverBefore != 0 ? "unavailable" : kind, null, null));
    }
  }

  private final class RecoveryAttempt extends Attempt {
    private final WalletImportRequest.Preview preview;
    private final Consumer<ImportResult> completion;

    RecoveryAttempt(Activity activity, KeyguardManager lock, WalletExportRequest.Owner owner, WalletImportRequest.Preview preview,
        long recoverBefore, Consumer<ImportResult> completion) {
      super(activity, lock, owner, Stage.WAITING_FOR_RESIDENT, recoverBefore);
      this.preview = preview;
      this.completion = completion;
    }

    @Override String title() { return activity.getString(R.string.eliza_wallet_import_recovery); }
    @Override String detail() {
      var target = preview.target();
      return activity.getString(R.string.eliza_wallet_import_address, target.family().label, target.address());
    }

    @Override void authorized() {
      AgentService.finishWalletImport(owner, preview, WalletImportRequest.Action.RECOVER)
        .whenComplete((outcome, failed) -> main.post(() -> {
          if (!live()) return;
          if (!entitled() || !AgentService.verifiedWalletOwner(owner) || outcome == null || outcome.isEmpty()) {
            close("unavailable");
          } else if (dispose()) {
            completion.accept(importResult(outcome.get()));
          }
        }));
    }

    @Override void clearProtectedValues() {}
    @Override void answer(String kind) { completion.accept(new ImportResult("unavailable", null, null)); }
  }

  private static ImportResult importResult(WalletImportRequest.Outcome outcome) {
    return new ImportResult(outcome.kind(), outcome.target().family().wire, outcome.target().address());
  }
}
