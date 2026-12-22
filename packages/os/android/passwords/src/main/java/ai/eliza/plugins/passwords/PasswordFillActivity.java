package ai.eliza.plugins.passwords;

import ai.eliza.plugins.securestore.nativeonly.PasswordVaultStore;
import ai.eliza.plugins.securestore.nativeonly.PaymentCardRecords;
import ai.eliza.plugins.securestore.nativeonly.PaymentCardVaultStore;
import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.service.autofill.Dataset;
import android.view.autofill.AutofillId;
import android.view.autofill.AutofillManager;
import android.view.autofill.AutofillValue;
import java.time.YearMonth;
import java.util.List;
import java.util.Locale;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Authentication target of the fill dataset. Requires a fresh unlock in this picker and an
 * explicit choice of one entry bound to the admitted origin or app. Returns exactly one Dataset to the
 * framework, which fills only the request's own field ids. Nothing else leaves this Activity.
 */
public class PasswordFillActivity extends Activity {
  private PasswordFormPolicy.Target target;
  private PasswordSheet sheet;
  private PasswordVaultAccess access;
  private String requestToken;
  private long ticket;
  private boolean prompting, finished, startInForeground;
  private PasswordSurfaces.Hold surface;

  @Override protected void onCreate(Bundle state) {
    super.onCreate(state);
    surface = PasswordSurfaces.open();
    setResult(RESULT_CANCELED);
    sheet = new PasswordSheet(this);
    if (!PasswordVaultAccess.admitted(this)) { cancel(); return; }
    try { access = PasswordVaultAccess.get(this); } catch (Exception unavailable) { cancel(); return; }
    Uri data = getIntent() == null ? null : getIntent().getData();
    // Saved state never restores a capability: recreated Activities start over.
    if (state != null || data == null || !access.config.tokenScheme.equals(data.getScheme())) { cancel(); return; }
    requestToken = data.getSchemeSpecificPart();
    target = access.requests.takeFill(requestToken);
    if (target == null || (target.isCard() && !access.config.autofillCards)) { cancel(); return; }
    sheet.title.setText(target.isCard() ? R.string.eliza_passwords_fill_card_title : R.string.eliza_passwords_fill_title);
    sheet.subtitle.setText(getString(R.string.eliza_passwords_fill_for, PasswordSheet.subject(this, target)));
    sheet.root.addView(sheet.button(this, getString(R.string.eliza_passwords_cancel), view -> cancel()));
    // Every fill authenticates in this picker. An earlier unlock (Settings, another fill) is
    // never reused here: begin() in PasswordUnlock drops any existing grant first.
    if (access.deviceUnlockedCustody()) startInForeground = true; else unlock();
  }

  @Override protected void onPostResume() {
    super.onPostResume();
    if (!startInForeground || finished) return;
    startInForeground = false;
    unlock();
  }

  private void unlock() {
    prompting = true;
    PasswordUnlock.prompt(this, new PasswordUnlock.Result() {
      @Override public void unlocked(long granted) { ticket = granted; prompting = false; if (!finished) load(); }
      @Override public void failed(String code) {
        prompting = false;
        if (finished) return;
        if ("no-screen-lock".equals(code)) sheet.status.setText(R.string.eliza_passwords_no_screen_lock); else cancel();
      }
    });
  }

  private boolean current() { return !finished && target != null && access.requests.currentFill(requestToken) && access.unlocked(ticket); }

  private boolean cardTargetPermitted(JSONObject card, PasswordFormPolicy.Target request) throws Exception {
    if (!request.web() && PasswordVaultAccess.currentSigner(this, request.appPackage) == null) return false;
    List<String> bindings = PaymentCardVaultStore.bindings(card);
    if (bindings.isEmpty()) return true;
    return PasswordMatching.matches(bindings, request, (pkg, cert) -> PasswordsConfig.signedBy(this, pkg, cert));
  }

  private void load() {
    long owner = ticket;
    PasswordFormPolicy.Target request = target;
    PasswordSheet.IO.execute(() -> {
      JSONArray choices = new JSONArray();
      boolean failed = false;
      try {
        if (request.isCard()) {
          if (access.config.autofillCards && (request.web() || PasswordVaultAccess.currentSigner(this, request.appPackage) != null)) {
            JSONArray cards = access.useCards(owner, PaymentCardVaultStore::exportEntries);
            for (int i = 0; i < cards.length(); i++) {
              JSONObject card = cards.getJSONObject(i);
              if (cardTargetPermitted(card, request)) choices.put(PaymentCardVaultStore.summaryOf(card));
            }
          }
        } else {
          JSONArray entries = access.use(owner, PasswordVaultStore::entries);
          for (int i = 0; i < entries.length(); i++) {
            JSONObject entry = entries.getJSONObject(i);
            if (PasswordMatching.matches(PasswordVaultStore.bindings(entry), request, (pkg, cert) -> PasswordsConfig.signedBy(this, pkg, cert))) choices.put(entry);
          }
        }
      } catch (Exception unavailable) { failed = true; }
      boolean unavailable = failed;
      runOnUiThread(() -> show(choices, unavailable));
    });
  }

  private void show(JSONArray choices, boolean unavailable) {
    if (!current()) { if (!finished && !prompting) cancel(); return; }
    sheet.list.removeAllViews();
    if (unavailable) { sheet.status.setText(R.string.eliza_passwords_unavailable); return; }
    if (choices.length() == 0) {
      sheet.status.setText(getString(target.isCard() ? R.string.eliza_passwords_fill_card_none : R.string.eliza_passwords_fill_none, PasswordSheet.subject(this, target)));
      return;
    }
    for (int i = 0; i < choices.length(); i++) {
      JSONObject entry = choices.optJSONObject(i);
      String id = entry.optString("id");
      String label;
      if (target.isCard()) {
        String brand = entry.optString("brand", "card").toUpperCase(Locale.ROOT);
        String last4 = entry.optString("last4", "");
        int month = entry.optInt("expiryMonth", 0);
        int year = entry.optInt("expiryYear", 0);
        label = entry.optString("label") + "\n" + brand + " •••• " + last4 + String.format(Locale.ROOT, " (%02d/%d)", month, year);
        if (PaymentCardRecords.expired(month, year, YearMonth.now())) label += " · " + getString(R.string.eliza_passwords_card_expired);
      } else {
        String username = entry.optString("username");
        label = entry.optString("label") + "\n" + (username.isEmpty() ? getString(R.string.eliza_passwords_no_username) : username);
      }
      sheet.list.addView(sheet.button(this, label, view -> choose(id)));
    }
  }

  private static void putTextIfPresent(Dataset.Builder builder, Object fieldId, String value) {
    if (fieldId != null && value != null && !value.isEmpty()) {
      builder.setValue((AutofillId) fieldId, AutofillValue.forText(value));
    }
  }

  private void choose(String id) {
    if (!current()) { cancel(); return; }
    long owner = ticket;
    PasswordFormPolicy.Target request = target;
    for (int i = 0; i < sheet.list.getChildCount(); i++) sheet.list.getChildAt(i).setEnabled(false);
    PasswordSheet.IO.execute(() -> {
      Dataset dataset = null;
      try {
        if (request.isCard()) {
          if (access.config.autofillCards) {
            JSONObject record = access.useCards(owner, store -> store.get(id));
            if (cardTargetPermitted(record, request)) {
              Dataset.Builder builder = new Dataset.Builder(ElizaPasswordAutofillService.presentation(this, record.optString("label", "")));
              putTextIfPresent(builder, request.cardNumberId, record.getString("cardNumber"));
              putTextIfPresent(builder, request.cardholderNameId, record.optString("cardholderName", ""));
              int month = record.getInt("expiryMonth");
              int year = record.getInt("expiryYear");
              putTextIfPresent(builder, request.expiryId, String.format(Locale.ROOT, "%02d/%02d", month, year % 100));
              putTextIfPresent(builder, request.expiryMonthId, String.format(Locale.ROOT, "%02d", month));
              putTextIfPresent(builder, request.expiryYearId, String.valueOf(year));
              if (access.config.keepCardSecurityCode) putTextIfPresent(builder, request.cvvId, record.optString("cvv", ""));
              putTextIfPresent(builder, request.postalCodeId, record.optString("billingZip", ""));
              putTextIfPresent(builder, request.streetAddressId, record.optString("billingAddress", ""));
              putTextIfPresent(builder, request.addressLocalityId, record.optString("billingCity", ""));
              putTextIfPresent(builder, request.addressRegionId, record.optString("billingRegion", ""));
              putTextIfPresent(builder, request.addressCountryId, record.optString("billingCountry", ""));
              dataset = builder.build();
            }
          }
        } else {
          JSONObject record = access.use(owner, store -> store.get(id));
          // Re-check the binding against the record actually read, not the earlier listing.
          if (PasswordMatching.matches(PasswordVaultStore.bindings(record), request, (pkg, cert) -> PasswordsConfig.signedBy(this, pkg, cert))) {
            Dataset.Builder builder = new Dataset.Builder(ElizaPasswordAutofillService.presentation(this, record.optString("label", "")))
              .setValue((AutofillId) request.passwordId, AutofillValue.forText(record.getString("password")));
            if (request.usernameId != null) builder.setValue((AutofillId) request.usernameId, AutofillValue.forText(record.getString("username")));
            dataset = builder.build();
          }
        }
      } catch (Exception unavailable) { dataset = null; }
      Dataset result = dataset;
      runOnUiThread(() -> {
        if (result == null || !current() || !access.requests.claimFill(requestToken)) { cancel(); return; }
        finished = true;
        setResult(RESULT_OK, new Intent().putExtra(AutofillManager.EXTRA_AUTHENTICATION_RESULT, result));
        finish();
      });
    });
  }

  private void cancel() {
    if (finished) return;
    finished = true; target = null;
    if (access != null) { access.requests.cancelFill(requestToken); access.lock(ticket); }
    setResult(RESULT_CANCELED); finish();
  }

  @Override protected void onStop() {
    super.onStop();
    // The device-credential screen stops this Activity while it is in front; anything else
    // abandons the request rather than leaving a picker for a stale form.
    if (!prompting && !isChangingConfigurations()) cancel();
  }

  @Override protected void onDestroy() {
    cancel();
    if (access != null) { access.requests.cancelFill(requestToken); access.lock(ticket); }
    target = null;
    surface.close();
    super.onDestroy();
  }
}
