// spec/os/android/passwords/vault.md, "A card security code is kept, asked for and filled only when the host opts in"; spec/os/android/passwords/vault.md, "An edited card keeps the billing address left in the editor, and an expired card is kept and marked"
package ai.eliza.plugins.passwords;

import ai.eliza.plugins.securestore.nativeonly.PaymentCardRecords;
import ai.eliza.plugins.securestore.nativeonly.PaymentCardVaultStore;
import ai.eliza.plugins.securestore.nativeonly.PasswordVaultStore;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.Application;
import android.os.Bundle;
import android.text.InputFilter;
import android.text.InputType;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import androidx.appcompat.widget.AppCompatEditText;
import java.io.IOException;
import java.time.YearMonth;
import java.util.function.BooleanSupplier;
import org.json.JSONObject;

/**
 * Native-only protected card editor. Drafts remain in a FLAG_SECURE native dialog and never cross
 * the Capacitor bridge. Editing an existing card never loads the stored PAN or CVV back into the
 * input fields: leaving the card number blank preserves the stored PAN.
 */
final class CardEditor implements Application.ActivityLifecycleCallbacks {
  interface Result { void saved(String id, long revision); void cancelled(); }
  static final class Busy extends Exception {}
  private static CardEditor current;
  private final Activity owner;
  private final PasswordVaultAccess access;
  private final long ticket;
  private final AlertDialog dialog;
  private final EditText label, cardNumber, cardholderName, expiryMonth, expiryYear, cvv, billingZip, billingAddress, billingCity, billingRegion, billingCountry;
  private final TextView keepHint, expiredHint, error;
  private final Object ownerMonitor;
  private final BooleanSupplier stillCurrent;
  private PasswordVaultAccess.LockSubscription lockWatch;
  private final Result result;
  private final String entryId;
  private final PasswordSurfaces.Hold surface;
  private long revision;
  private boolean finished, stale;

  // spec/os/android/passwords/vault.md, "A native card editor saves only for its original unlock and owner"
  static void open(Activity activity, PasswordVaultAccess access, long ticket, PasswordEditorPolicy.Request request,
      Object ownerMonitor, BooleanSupplier stillCurrent, Result result) throws Exception {
    if (current != null) throw new Busy();
    if (activity.isFinishing() || activity.isDestroyed()) throw new PasswordVaultAccess.Locked();
    JSONObject entry = access.useEditorCards(ticket, ownerMonitor, stillCurrent,
      store -> request.editing() ? store.editable(request.entryId) : null);
    if (request.editing()) {
      if (entry == null) throw new IOException("Card no longer exists");
      if (entry.optLong("revision", 0) != request.expectedRevision) throw new PasswordVaultStore.RevisionConflict();
    }
    CardEditor editor = new CardEditor(activity, access, ticket, request.entryId, ownerMonitor, stillCurrent, result);
    SecretSurfaces.dismiss();
    current = editor;
    activity.registerActivityLifecycleCallbacks(editor);
    try {
      editor.lockWatch = access.onLocked(ticket, editor::cancel);
      if (editor.finished) return;
      if (entry != null) editor.show(entry);
      access.placeDraft(request, EditorDrafts.Kind.CARD_NUMBER, editor.cardNumber);
      editor.dialog.show();
    } catch (Exception failure) { editor.clear(); throw failure; }
  }

  private CardEditor(Activity activity, PasswordVaultAccess access, long ticket, String entryId,
      Object ownerMonitor, BooleanSupplier stillCurrent, Result result) {
    this.owner = activity;
    this.access = access;
    this.ticket = ticket;
    this.ownerMonitor = ownerMonitor;
    this.stillCurrent = stillCurrent;
    this.entryId = entryId;
    this.result = result;
    LinearLayout fields = new LinearLayout(activity) {
      @Override public boolean dispatchTouchEvent(android.view.MotionEvent event) {
        if ((event.getFlags() & (android.view.MotionEvent.FLAG_WINDOW_IS_OBSCURED | android.view.MotionEvent.FLAG_WINDOW_IS_PARTIALLY_OBSCURED)) != 0) return false;
        return super.dispatchTouchEvent(event);
      }
    };
    fields.setOrientation(LinearLayout.VERTICAL);
    fields.setSaveEnabled(false);
    fields.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
    int pad = PasswordSheet.dp(activity, 20);
    fields.setPadding(pad, pad, pad, pad);
    label = field(activity, fields, R.string.eliza_passwords_card_editor_label, InputType.TYPE_CLASS_TEXT, PaymentCardVaultStore.MAX_LABEL, false);
    cardNumber = field(activity, fields, R.string.eliza_passwords_card_editor_number, InputType.TYPE_CLASS_NUMBER, 28, true);
    keepHint = new TextView(activity);
    keepHint.setVisibility(View.GONE);
    fields.addView(keepHint);
    cardholderName = field(activity, fields, R.string.eliza_passwords_card_editor_holder, InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PERSON_NAME, PaymentCardVaultStore.MAX_CARDHOLDER, false);
    expiryMonth = field(activity, fields, R.string.eliza_passwords_card_editor_exp_month, InputType.TYPE_CLASS_NUMBER, 2, false);
    expiryYear = field(activity, fields, R.string.eliza_passwords_card_editor_exp_year, InputType.TYPE_CLASS_NUMBER, 4, false);
    expiredHint = new TextView(activity);
    expiredHint.setText(R.string.eliza_passwords_card_expired);
    expiredHint.setVisibility(View.GONE);
    fields.addView(expiredHint);
    cvv = !access.config.keepCardSecurityCode ? null : field(activity, fields, R.string.eliza_passwords_card_editor_cvv, InputType.TYPE_CLASS_NUMBER | InputType.TYPE_NUMBER_VARIATION_PASSWORD, 4, true);
    billingZip = field(activity, fields, R.string.eliza_passwords_card_editor_zip, InputType.TYPE_CLASS_TEXT, PaymentCardVaultStore.MAX_ZIP, false);
    billingAddress = field(activity, fields, R.string.eliza_passwords_card_editor_address, InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_POSTAL_ADDRESS, PaymentCardVaultStore.MAX_ADDRESS, false);
    billingCity = field(activity, fields, R.string.eliza_passwords_card_editor_city, InputType.TYPE_CLASS_TEXT, PaymentCardVaultStore.MAX_CITY, false);
    billingRegion = field(activity, fields, R.string.eliza_passwords_card_editor_region, InputType.TYPE_CLASS_TEXT, PaymentCardVaultStore.MAX_REGION, false);
    billingCountry = field(activity, fields, R.string.eliza_passwords_card_editor_country, InputType.TYPE_CLASS_TEXT, PaymentCardVaultStore.MAX_COUNTRY, false);
    error = new TextView(activity);
    error.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
    fields.addView(error);
    ScrollView scroll = new ScrollView(activity);
    scroll.setSaveEnabled(false);
    scroll.addView(fields);
    dialog = new AlertDialog.Builder(activity)
      .setTitle(entryId == null ? R.string.eliza_passwords_card_editor_title : R.string.eliza_passwords_card_editor_edit_title)
      .setView(scroll)
      .setNegativeButton(R.string.eliza_passwords_cancel, (shown, which) -> cancel())
      .setPositiveButton(R.string.eliza_passwords_save, null)
      .create();
    dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
    dialog.setOnCancelListener(shown -> cancel());
    dialog.setOnDismissListener(shown -> cancel());
    dialog.setOnShowListener(shown -> {
      protectAction(dialog.getButton(AlertDialog.BUTTON_NEGATIVE));
      Button save = dialog.getButton(AlertDialog.BUTTON_POSITIVE);
      protectAction(save);
      save.setOnClickListener(view -> submit());
    });
    surface = PasswordSurfaces.open();
  }

  private void show(JSONObject entry) throws Exception {
    revision = entry.optLong("revision", 0);
    label.setText(entry.getString("label"));
    cardNumber.setText("");
    keepHint.setText(owner.getString(R.string.eliza_passwords_card_editor_keep_number, entry.optString("last4", "")));
    keepHint.setVisibility(View.VISIBLE);
    cardholderName.setText(entry.optString("cardholderName", ""));
    expiryMonth.setText(String.valueOf(entry.getInt("expiryMonth")));
    expiryYear.setText(String.valueOf(entry.getInt("expiryYear")));
    expiredHint.setVisibility(PaymentCardRecords.expired(entry.getInt("expiryMonth"), entry.getInt("expiryYear"), YearMonth.now()) ? View.VISIBLE : View.GONE);
    if (cvv != null) cvv.setText("");
    billingZip.setText(entry.optString("billingZip", ""));
    billingAddress.setText(entry.optString("billingAddress", ""));
    billingCity.setText(entry.optString("billingCity", ""));
    billingRegion.setText(entry.optString("billingRegion", ""));
    billingCountry.setText(entry.optString("billingCountry", ""));
  }

  private void submit() {
    if (finished) return;
    if (stale) { reload(); return; }
    try {
      JSONObject saved = access.useEditorCards(ticket, ownerMonitor, stillCurrent, store -> {
        String numberDraft = cardNumber.getText().toString().trim();
        if (entryId == null && numberDraft.isEmpty()) throw new IllegalArgumentException();
        int month = Integer.parseInt(expiryMonth.getText().toString().trim());
        int year = Integer.parseInt(expiryYear.getText().toString().trim());
        String cvvDraft = cvv == null ? "" : cvv.getText().toString().trim();
        PaymentCardVaultStore.CardInput input = new PaymentCardVaultStore.CardInput(
          label.getText().toString(),
          numberDraft.isEmpty() ? null : numberDraft,
          cardholderName.getText().toString(),
          month,
          year,
          billingZip.getText().toString(),
          cvvDraft.isEmpty() ? null : cvvDraft,
          null,
          billingAddress.getText().toString(),
          billingCity.getText().toString(),
          billingRegion.getText().toString(),
          billingCountry.getText().toString(),
          null, null, null, null);
        return store.commitCard(entryId, revision, input);
      });
      finish(saved.getString("id"), saved.getLong("revision"));
    } catch (PasswordVaultStore.RevisionConflict conflict) {
      if (entryId == null) { error.setText(R.string.eliza_passwords_editor_changed_retry); return; }
      stale = true;
      error.setText(R.string.eliza_passwords_card_editor_changed);
      dialog.getButton(AlertDialog.BUTTON_POSITIVE).setText(R.string.eliza_passwords_editor_reload);
    } catch (PasswordVaultAccess.Locked | PasswordVaultAccess.NotAdmitted | PasswordVaultAccess.KeyInvalidated locked) { cancel(); }
    catch (Exception failure) { error.setText(R.string.eliza_passwords_card_editor_invalid); }
  }

  private void reload() {
    Button save = dialog.getButton(AlertDialog.BUTTON_POSITIVE);
    try {
      JSONObject entry = access.useEditorCards(ticket, ownerMonitor, stillCurrent, store -> store.editable(entryId));
      if (entry == null) { error.setText(R.string.eliza_passwords_card_editor_gone); save.setVisibility(View.GONE); return; }
      show(entry);
      stale = false;
      error.setText("");
      save.setText(R.string.eliza_passwords_save);
    } catch (PasswordVaultAccess.Locked | PasswordVaultAccess.NotAdmitted | PasswordVaultAccess.KeyInvalidated locked) { cancel(); }
    catch (Exception failure) { error.setText(R.string.eliza_passwords_card_editor_invalid); }
  }

  private static void protectAction(Button action) {
    action.setFilterTouchesWhenObscured(true);
    action.setOnTouchListener((view, event) -> (event.getFlags() &
      (android.view.MotionEvent.FLAG_WINDOW_IS_OBSCURED | android.view.MotionEvent.FLAG_WINDOW_IS_PARTIALLY_OBSCURED)) != 0);
  }

  private static EditText field(Activity activity, LinearLayout parent, int title, int inputType, int max, boolean secret) {
    TextView caption = new TextView(activity);
    caption.setText(title);
    parent.addView(caption);
    EditText value = new AppCompatEditText(activity) {
      @Override public boolean onTextContextMenuItem(int action) {
        if (secret && action != android.R.id.paste && action != android.R.id.pasteAsPlainText && action != android.R.id.selectAll) return false;
        return super.onTextContextMenuItem(action);
      }
    };
    value.setId(View.generateViewId());
    caption.setLabelFor(value.getId());
    value.setContentDescription(activity.getString(title));
    value.setSingleLine(true);
    value.setInputType(inputType);
    int[] editRevision = {0};
    value.setFilters(new InputFilter[]{(source, start, end, dest, dstart, dend) -> {
      int rev = ++editRevision[0];
      if ((long) dest.length() - (dend - dstart) + end - start <= max) return null;
      value.post(() -> { if (rev == editRevision[0]) value.setError(activity.getString(R.string.eliza_passwords_editor_too_long, max)); });
      return dest.subSequence(dstart, dend);
    }});
    value.setMinHeight(PasswordSheet.dp(activity, 48));
    value.setSaveEnabled(false);
    value.setSaveFromParentEnabled(false);
    value.setFilterTouchesWhenObscured(true);
    value.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
    value.setImeOptions(android.view.inputmethod.EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING);
    parent.addView(value);
    return value;
  }

  private boolean clear() {
    if (finished) return false;
    finished = true;
    if (lockWatch != null) lockWatch.close();
    owner.unregisterActivityLifecycleCallbacks(this);
    if (current == this) current = null;
    label.setText(""); cardNumber.setText(""); cardholderName.setText("");
    expiryMonth.setText(""); expiryYear.setText(""); if (cvv != null) cvv.setText("");
    billingZip.setText(""); billingAddress.setText("");
    billingCity.setText(""); billingRegion.setText(""); billingCountry.setText("");
    dismissAttached(dialog);
    surface.close();
    return true;
  }

  private static void dismissAttached(AlertDialog shown) {
    if (shown == null || !shown.isShowing()) return;
    View decor = shown.getWindow().peekDecorView();
    if (decor != null && decor.isAttachedToWindow()) shown.dismiss();
  }

  @Override public void onActivityStopped(Activity activity) { if (activity == owner) cancel(); }
  @Override public void onActivityPreDestroyed(Activity activity) { if (activity == owner) cancel(); }
  @Override public void onActivityCreated(Activity activity, Bundle state) {}
  @Override public void onActivityStarted(Activity activity) {}
  @Override public void onActivityResumed(Activity activity) {}
  @Override public void onActivityPaused(Activity activity) {}
  @Override public void onActivitySaveInstanceState(Activity activity, Bundle state) {}
  @Override public void onActivityDestroyed(Activity activity) {}

  static void dismissLocked() {
    CardEditor editor = current;
    if (editor != null && !editor.access.unlocked(editor.ticket)) editor.cancel();
  }

  private void finish(String id, long saved) { if (clear()) result.saved(id, saved); }
  private void cancel() { if (clear()) result.cancelled(); }

  static void dismiss() { CardEditor editor = current; if (editor != null) editor.cancel(); }
  static void dismiss(Activity owner) { CardEditor editor = current; if (editor != null && editor.owner == owner) editor.cancel(); }
}
