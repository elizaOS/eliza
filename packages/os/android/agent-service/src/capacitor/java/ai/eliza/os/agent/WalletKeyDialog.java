// spec/os/agentService/channel.md, "A call is refused before any I/O unless the agent is serving, its id is free and its list admits it"
package ai.eliza.os.agent;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.Application;
import android.app.KeyguardManager;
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
import android.view.View;
import android.view.WindowManager;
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
import java.util.concurrent.CompletableFuture;
import java.util.function.BiFunction;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;

public final class WalletKeyDialog {
  public record ImportResult(String kind, String family, String address) {}

  private enum Stage { AUTHENTICATING, WAITING_FOR_FOREGROUND, AUTHORIZED }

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
      active.prompt();
    });
  }

  public void retire() { main.post(() -> { if (active != null) active.close("cancelled"); }); }

  private static boolean foreground(Activity activity) {
    return !activity.isFinishing() && !activity.isDestroyed() && activity instanceof LifecycleOwner owner
      && owner.getLifecycle().getCurrentState().isAtLeast(Lifecycle.State.RESUMED);
  }

  private static void protect(View value) {
    value.setFilterTouchesWhenObscured(true);
    value.setSaveEnabled(false);
    value.setSaveFromParentEnabled(false);
    value.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
    value.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
    value.setImportantForContentCapture(View.IMPORTANT_FOR_CONTENT_CAPTURE_NO);
  }

  private abstract class Attempt implements Application.ActivityLifecycleCallbacks {
    final Activity activity;
    final WalletExportRequest.Owner owner;
    private final KeyguardManager lock;
    private final long authenticateBefore = SystemClock.elapsedRealtime() + AUTHENTICATION_TIMEOUT;
    private final CancellationSignal cancellation = new CancellationSignal();
    private final Runnable deadline = () -> close("cancelled");
    private final Runnable watch = this::watch;
    private Stage stage = Stage.AUTHENTICATING;
    private AutoCloseable observation;
    private ActivityResultLauncher<Intent> deviceCredential;
    private AlertDialog dialog;
    private long visibleUntil;
    private boolean wasFocused;

    Attempt(Activity activity, KeyguardManager lock, WalletExportRequest.Owner owner) {
      this.activity = activity; this.lock = lock; this.owner = owner;
    }

    abstract String title();
    abstract String detail();
    abstract void authorized();
    abstract void clearProtectedValues();
    abstract void answer(String kind);

    private void prompt() {
      activity.getApplication().registerActivityLifecycleCallbacks(this);
      observation = AgentService.observe(() -> main.post(() -> { if (!ownerCurrent()) close("cancelled"); }));
      main.postDelayed(deadline, AUTHENTICATION_TIMEOUT);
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

    private boolean ownerCurrent() { return owner.equals(AgentService.walletOwner()); }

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
        if (dialog != null) {
          dialog.setOnDismissListener(null);
          dialog.dismiss();
        }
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

    final void close(String kind) {
      if (!live()) return;
      active = null;
      main.removeCallbacks(deadline);
      main.removeCallbacks(watch);
      cancellation.cancel();
      if (deviceCredential != null) deviceCredential.unregister();
      activity.getApplication().unregisterActivityLifecycleCallbacks(this);
      if (observation != null) try { observation.close(); } catch (Exception ignored) { }
      clearProtectedValues();
      if (dialog != null) dialog.dismiss();
      answer(kind);
    }

    @Override public void onActivityResumed(Activity resumed) { if (resumed == activity) main.post(this::afterAuthentication); }
    @Override public void onActivityPaused(Activity paused) { if (paused == activity && dialog != null) close("cancelled"); }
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
        value = new TextView(activity);
        value.setTypeface(Typeface.MONOSPACE);
        value.setTextIsSelectable(false);
        protect(value);
        value.setText(secret);
        int padding = Math.round(24 * activity.getResources().getDisplayMetrics().density);
        value.setPadding(padding, padding, padding, padding);
        ScrollView values = new ScrollView(activity);
        values.addView(value);
        shown = present(new AlertDialog.Builder(activity).setTitle(R.string.eliza_wallet_export_title)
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
    private ImportResult saved;
    private boolean confirming;

    ImportAttempt(Activity activity, KeyguardManager lock, WalletExportRequest.Family family,
        WalletExportRequest.Owner owner, Consumer<ImportResult> completion) {
      super(activity, lock, owner);
      this.family = family; this.completion = completion;
    }

    @Override String title() { return activity.getString(R.string.eliza_wallet_import_prompt); }
    @Override String detail() { return activity.getString(R.string.eliza_wallet_import_target, family.label); }

    @Override void authorized() {
      input = new EditText(activity) {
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
      AlertDialog entry = new AlertDialog.Builder(activity).setTitle(title()).setView(input)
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
        review.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(ignored -> save(review, checked));
    }

    private void save(AlertDialog review, WalletImportRequest.Preview checked) {
      if (!entitled() || !AgentService.verifiedWalletOwner(owner)) { close("cancelled"); return; }
      if (confirming) return;
      confirming = true;
      review.setCancelable(false);
      review.setCanceledOnTouchOutside(false);
      review.getButton(AlertDialog.BUTTON_POSITIVE).setEnabled(false);
      review.getButton(AlertDialog.BUTTON_NEGATIVE).setEnabled(false);
      AgentService.finishWalletImport(owner, checked, WalletImportRequest.Action.COMMIT)
        .thenCompose(outcome -> outcome == null
          ? AgentService.finishWalletImport(owner, checked, WalletImportRequest.Action.RECOVER)
          : CompletableFuture.completedFuture(outcome))
        .whenComplete((outcome, failed) -> main.post(() -> {
          if (!live()) return;
          if (!entitled() || !AgentService.verifiedWalletOwner(owner) || failed != null || outcome == null) {
            close("unavailable");
            return;
          }
          saved = new ImportResult(outcome.kind(), family.wire, outcome.target().address());
          preview = null;
          close(saved.kind());
        }));
    }

    @Override void clearProtectedValues() {
      if (input != null) input.getText().clear();
      if (preview != null && !confirming) AgentService.finishWalletImport(owner, preview, WalletImportRequest.Action.CANCEL);
      preview = null;
    }

    @Override void answer(String kind) {
      completion.accept(saved != null ? saved : new ImportResult(confirming ? "unavailable" : kind, null, null));
    }
  }
}
