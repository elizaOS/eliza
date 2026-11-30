// spec/os/agentService/channel.md, "A call is refused before any I/O unless the agent is serving, its id is free and its list admits it"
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
import android.view.ContextThemeWrapper;
import android.view.View;
import android.view.WindowManager;
import android.view.contentcapture.ContentCaptureManager;
import android.widget.ScrollView;
import android.widget.TextView;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.ActivityResultRegistryOwner;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.lifecycle.Lifecycle;
import androidx.lifecycle.LifecycleOwner;
import java.util.UUID;
import java.util.function.Consumer;

public final class WalletKeyDialog {
  private enum Stage { AUTHENTICATING, WAITING_FOR_FOREGROUND, LOADING, SHOWING }

  private static final long AUTHENTICATION_TIMEOUT = 120_000;
  private static final long VISIBLE_MILLIS = 30_000;
  private final Handler main = new Handler(Looper.getMainLooper());
  private Attempt active;

  public void reveal(Activity activity, String family, String address, Consumer<String> answer) {
    WalletExportRequest.Target target = WalletExportRequest.Target.parse(family, address);
    if (target == null || activity == null) { answer.accept("unavailable"); return; }
    main.post(() -> {
      WalletExportRequest.Owner owner = AgentService.walletExportOwner();
      KeyguardManager lock = activity.getSystemService(KeyguardManager.class);
      if (active != null || owner == null || lock == null || !lock.isDeviceSecure() || lock.isDeviceLocked()
          || !foreground(activity) || !activity.hasWindowFocus() || !AgentService.verifiedWalletOwner(owner)) {
        answer.accept("unavailable");
        return;
      }
      active = new Attempt(activity, lock, target, owner, answer);
      active.prompt();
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

  private final class Attempt implements Application.ActivityLifecycleCallbacks {
    private final Activity activity;
    private final KeyguardManager lock;
    private final WalletExportRequest.Target target;
    private final WalletExportRequest.Owner owner;
    private final long authenticateBefore = SystemClock.elapsedRealtime() + AUTHENTICATION_TIMEOUT;
    private final CancellationSignal cancellation = new CancellationSignal();
    private final Runnable deadline = () -> close("cancelled");
    private final Runnable watch = this::watch;
    private Stage stage = Stage.AUTHENTICATING;
    private Consumer<String> answer;
    private AutoCloseable observation;
    private ActivityResultLauncher<Intent> deviceCredential;
    private AlertDialog dialog;
    private TextView value;
    private long shownAt;
    private boolean wasFocused;

    Attempt(Activity activity, KeyguardManager lock, WalletExportRequest.Target target, WalletExportRequest.Owner owner, Consumer<String> answer) {
      this.activity = activity; this.lock = lock; this.target = target; this.owner = owner; this.answer = answer;
    }

    private void prompt() {
      activity.getApplication().registerActivityLifecycleCallbacks(this);
      observation = AgentService.observe(() -> main.post(() -> { if (!ownerCurrent()) close("cancelled"); }));
      main.postDelayed(deadline, AUTHENTICATION_TIMEOUT);
      try {
        String title = activity.getString(R.string.eliza_wallet_export_prompt);
        String detail = activity.getString(R.string.eliza_wallet_export_target, target.family().label, target.address());
        if (Build.VERSION.SDK_INT < 30) {
          promptScreenLock(title, detail);
          return;
        }
        BiometricPrompt.Builder prompt = new BiometricPrompt.Builder(activity)
          .setTitle(title).setSubtitle(detail)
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

    private boolean ownerCurrent() { return owner.equals(AgentService.walletExportOwner()); }

    private boolean entitled() { return active == this && foreground(activity) && !lock.isDeviceLocked() && ownerCurrent(); }

    private void afterAuthentication() {
      if (active != this || stage != Stage.WAITING_FOR_FOREGROUND) return;
      if (!ownerCurrent() || activity.isFinishing() || activity.isDestroyed() || SystemClock.elapsedRealtime() >= authenticateBefore) {
        close("cancelled");
        return;
      }
      if (!foreground(activity)) return;
      if (!entitled()) { close("cancelled"); return; }
      stage = Stage.LOADING;
      main.removeCallbacks(deadline);
      main.postDelayed(deadline, WalletExportRequest.EXPIRY_MILLIS);
      AgentService.exportWallet(owner, target).whenComplete((secret, failed) -> main.post(() -> {
        if (active != this || stage != Stage.LOADING) return;
        if (!entitled() || !AgentService.verifiedWalletOwner(owner)) { close("cancelled"); return; }
        if (failed != null || secret == null) { close("unavailable"); return; }
        show(secret);
      }));
    }

    private void show(String secret) {
      try {
        Context context = protectedViewContext(activity);
        value = new TextView(context);
        value.setTypeface(Typeface.MONOSPACE);
        value.setTextIsSelectable(false);
        value.setSaveEnabled(false);
        value.setSaveFromParentEnabled(false);
        value.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        value.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        if (Build.VERSION.SDK_INT >= 30) value.setImportantForContentCapture(View.IMPORTANT_FOR_CONTENT_CAPTURE_NO);
        value.setText(secret);
        int padding = Math.round(24 * activity.getResources().getDisplayMetrics().density);
        value.setPadding(padding, padding, padding, padding);
        ScrollView values = new ScrollView(context);
        values.addView(value);
        dialog = new AlertDialog.Builder(context).setTitle(R.string.eliza_wallet_export_title)
          .setView(values).setPositiveButton(R.string.eliza_wallet_export_hide, null).create();
        dialog.setOwnerActivity(activity);
        dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        dialog.setOnDismissListener(ignored -> close("cancelled"));
        if (!entitled()) { close("cancelled"); return; }
        dialog.show();
        stage = Stage.SHOWING;
        shownAt = SystemClock.elapsedRealtime();
        main.removeCallbacks(deadline);
        main.post(watch);
      } catch (RuntimeException unavailable) {
        close("unavailable");
      }
    }

    private void watch() {
      long remaining = VISIBLE_MILLIS - (SystemClock.elapsedRealtime() - shownAt);
      boolean focused = dialog != null && dialog.getWindow().getDecorView().hasWindowFocus();
      if (remaining <= 0 || !entitled() || (wasFocused && !focused)) close("cancelled");
      else main.postDelayed(watch, Math.min(250, remaining));
      wasFocused |= focused;
    }

    private void reply(String kind) {
      Consumer<String> calling = answer;
      answer = null;
      if (calling != null) calling.accept(kind);
    }

    private void close(String kind) {
      if (active != this) return;
      active = null;
      main.removeCallbacks(deadline);
      main.removeCallbacks(watch);
      cancellation.cancel();
      if (deviceCredential != null) deviceCredential.unregister();
      activity.getApplication().unregisterActivityLifecycleCallbacks(this);
      if (observation != null) try { observation.close(); } catch (Exception ignored) { }
      if (value != null) value.setText("");
      if (dialog != null) dialog.dismiss();
      reply(stage == Stage.SHOWING ? "shown" : kind);
    }

    @Override public void onActivityResumed(Activity resumed) { if (resumed == activity) main.post(this::afterAuthentication); }
    @Override public void onActivityPaused(Activity paused) { if (paused == activity && stage == Stage.SHOWING) close("cancelled"); }
    @Override public void onActivityStopped(Activity stopped) {
      if (stopped == activity && (activity.isFinishing() || stage == Stage.LOADING || stage == Stage.SHOWING)) close("cancelled");
    }
    @Override public void onActivityDestroyed(Activity destroyed) { if (destroyed == activity) close("cancelled"); }
    @Override public void onActivityCreated(Activity created, Bundle state) {}
    @Override public void onActivityStarted(Activity started) {}
    @Override public void onActivitySaveInstanceState(Activity saved, Bundle state) {}
  }
}
