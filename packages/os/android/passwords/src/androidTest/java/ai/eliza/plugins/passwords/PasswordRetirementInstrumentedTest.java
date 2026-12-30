package ai.eliza.plugins.passwords;

import ai.eliza.plugins.securestore.nativeonly.PaymentCardVaultStore;
import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.os.SystemClock;
import android.view.View;
import android.view.inspector.WindowInspector;
import androidx.test.core.app.ActivityScenario;
import androidx.test.platform.app.InstrumentationRegistry;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;
import static org.junit.Assert.*;

public final class PasswordRetirementInstrumentedTest {
  // spec/os/android/passwords/vault.md, "A native card editor saves only for its original unlock and owner"
  @Test public void cardAdmissionBindsBothMonitorsToTheEntireWrite() throws Exception {
    var access = PasswordVaultAccess.get(InstrumentationRegistry.getInstrumentation().getTargetContext());
    Object owner = new Object();
    access.lock();
    long ticket = access.begin();
    assertTrue(access.complete(ticket, true));
    AtomicInteger writes = new AtomicInteger();
    try {
      access.useEditorCards(ticket, owner, () -> {
        assertTrue(Thread.holdsLock(access) && Thread.holdsLock(owner));
        return true;
      }, store -> {
        assertTrue(Thread.holdsLock(access) && Thread.holdsLock(owner));
        return writes.incrementAndGet();
      });
      try {
        access.useEditorCards(ticket, owner, () -> { throw new IllegalStateException(); }, store -> writes.incrementAndGet());
        fail("Unavailable owner admitted");
      } catch (PasswordVaultAccess.Locked expected) {}
      long replacement = access.begin();
      assertTrue(access.complete(replacement, true));
      try {
        access.useEditorCards(ticket, owner, () -> true, store -> writes.incrementAndGet());
        fail("Old ticket admitted");
      } catch (PasswordVaultAccess.Locked expected) {}
      assertEquals(1, writes.get());
    } finally { access.lock(); }
  }

  // spec/os/android/passwords/vault.md, "A card security code is kept, asked for and filled only when the host opts in"
  @Test public void anOlderCardFileThatMayHoldCodesIsDeletedOnlyAfterItsMove() throws Exception {
    var context = InstrumentationRegistry.getInstrumentation().getTargetContext();
    var custody = context.getSharedPreferences("eliza.passwords.custody-test", android.content.Context.MODE_PRIVATE);
    String alias = "eliza.older-cards-test." + java.util.UUID.randomUUID();
    var root = new java.io.File(context.getNoBackupFilesDir(), alias);
    var older = new PaymentCardVaultStore(root, alias, new byte[]{1}, null, true);
    try {
      older.saveCard(null, new PaymentCardVaultStore.CardInput("Synthetic", "4532148803436464", "", 5, 2099, "",
        "737", null, null, null, null, null, null, null, null, null));
      PasswordVaultAccess.retireOlderCards(custody, alias, false, older);
      assertTrue("Cards still waiting to move stay", older.exists());
      assertTrue(custody.edit().putBoolean(alias, true).commit());
      PasswordVaultAccess.retireOlderCards(custody, alias, true, older);
      assertTrue("A host that keeps codes keeps the file", older.exists());
      assertTrue(custody.edit().putBoolean(alias + PasswordVaultAccess.CARDS_MOVED_WITHOUT_CODES, true).commit());
      PasswordVaultAccess.retireOlderCards(custody, alias, false, older);
      assertTrue("A file rewritten before its move stays", older.exists());
      assertTrue(custody.edit().remove(alias + PasswordVaultAccess.CARDS_MOVED_WITHOUT_CODES).commit());
      PasswordVaultAccess.retireOlderCards(custody, alias, false, older);
      assertFalse(older.exists());
      var keys = java.security.KeyStore.getInstance("AndroidKeyStore");
      keys.load(null);
      assertFalse(keys.containsAlias(alias + ".cards"));
    } finally {
      older.destroy();
      custody.edit().clear().commit();
      root.delete();
    }
  }

  // spec/os/android/passwords/vault.md, "A native card editor saves only for its original unlock and owner"
  @Test public void lockNotificationIsWithdrawableAndCannotRetireAReplacement() throws Exception {
    var instrumentation = InstrumentationRegistry.getInstrumentation();
    var access = PasswordVaultAccess.get(instrumentation.getTargetContext());
    AtomicInteger retired = new AtomicInteger();
    AtomicInteger next = new AtomicInteger();
    access.lock();
    long first = access.begin();
    assertTrue(access.complete(first, true));
    try {
      instrumentation.runOnMainSync(() -> {
        access.onLocked(first, () -> {
          assertSame(android.os.Looper.getMainLooper(), android.os.Looper.myLooper());
          assertFalse(Thread.holdsLock(access));
          retired.incrementAndGet();
        });
        var withdrawn = access.onLocked(first, () -> fail("Withdrawn notification delivered"));
        synchronized (access) {
          access.lock(first);
          assertEquals(0, retired.get());
        }
        withdrawn.close();
        long replacement = access.begin();
        assertTrue(access.complete(replacement, true));
        access.onLocked(replacement, next::incrementAndGet);
        access.lock(first);
        assertTrue(access.unlocked(replacement));
      });
      instrumentation.waitForIdleSync();
      assertEquals(1, retired.get());
      assertEquals(0, next.get());
      assertTrue(access.unlocked());
      long newest = access.begin();
      assertTrue(access.complete(newest, true));
      instrumentation.waitForIdleSync();
      assertEquals(1, next.get());
      assertTrue(access.unlocked(newest));
      access.lockAndClose();
      instrumentation.waitForIdleSync();
      assertEquals(1, retired.get());
      assertEquals(1, next.get());
    } finally { access.lock(); }
  }

  @Test public void queuedDeliveryRequiresTheOriginalTicketAndCurrentOwner() throws Exception {
    var context = InstrumentationRegistry.getInstrumentation().getTargetContext();
    var access = PasswordVaultAccess.get(context);
    AtomicBoolean ownerAdmitted = new AtomicBoolean(true);
    AtomicInteger deliveries = new AtomicInteger();
    PasswordVaultAccess.setAdmission(ignored -> ownerAdmitted.get());
    try {
      long original = access.begin();
      assertTrue(access.complete(original, true));
      ownerAdmitted.set(false);
      try {
        access.useForOwner(context, original, ignored -> deliveries.incrementAndGet());
        fail("Retired owner delivered a queued secret");
      } catch (PasswordVaultAccess.NotAdmitted expected) { }
      try {
        access.use(original, ignored -> deliveries.incrementAndGet());
        fail("Retired owner reached the vault through use(ticket)");
      } catch (PasswordVaultAccess.NotAdmitted expected) { }
      try {
        access.use(ignored -> deliveries.incrementAndGet());
        fail("Retired owner reached the vault through use()");
      } catch (PasswordVaultAccess.NotAdmitted expected) { }
      assertEquals(0, deliveries.get());
      access.lockAndClose();
      ownerAdmitted.set(true);
      long replacement = access.begin();
      assertTrue(access.complete(replacement, true));
      try {
        access.useForOwner(context, original, ignored -> deliveries.incrementAndGet());
        fail("New unlock admitted the old request");
      } catch (PasswordVaultAccess.Locked expected) { }
      access.useForOwner(context, replacement, ignored -> deliveries.incrementAndGet());
      access.use(replacement, ignored -> deliveries.incrementAndGet());
      assertEquals(2, deliveries.get());
    } finally {
      access.lockAndClose();
      PasswordVaultAccess.setAdmission(ignored -> true);
    }
  }

  @Test public void unlockPromptRefusesARetiredOwner() {
    AtomicReference<String> failure = new AtomicReference<>();
    PasswordVaultAccess.setAdmission(ignored -> false);
    try (var scenario = ActivityScenario.launch(ClipboardActivity.class)) {
      scenario.onActivity(activity -> PasswordUnlock.prompt(activity, new PasswordUnlock.Result() {
        @Override public void unlocked(long ticket) { fail("Retired owner was unlocked"); }
        @Override public void failed(String code) { failure.set(code); }
      }));
      assertEquals("not-admitted", failure.get());
    } finally {
      PasswordVaultAccess.setAdmission(ignored -> true);
    }
  }

  @Test public void focusedRetirementClearsOurClipAndLeavesAReplacementAlone() {
    try (var scenario = ActivityScenario.launch(ClipboardActivity.class)) {
      awaitFocus(scenario);
      scenario.onActivity(activity -> {
        var clipboard = activity.getSystemService(ClipboardManager.class);
        assertNotNull(clipboard);
        SecretSurfaces.copy(activity, "synthetic-clip");
        var own = clipboard.getPrimaryClipDescription();
        assertNotNull(own);
        assertTrue(own.getLabel().toString().startsWith("eliza-passwords-"));
        SecretSurfaces.retireClipboard();
        assertNull(clipboard.getPrimaryClipDescription());
        SecretSurfaces.copy(activity, "synthetic-clip");
        clipboard.setPrimaryClip(ClipData.newPlainText("synthetic-replacement", "synthetic other app content"));
        SecretSurfaces.retireClipboard();
        var replacement = clipboard.getPrimaryClipDescription();
        assertNotNull(replacement);
        assertEquals("synthetic-replacement", replacement.getLabel());
        clipboard.clearPrimaryClip();
      });
    }
  }

  @Test public void lockingDismissesOnlyTheConfirmationOwnedAtRetirement() {
    AtomicInteger cancelled = new AtomicInteger();
    AtomicReference<Runnable> retired = new AtomicReference<>();
    try (var scenario = ActivityScenario.launch(ClipboardActivity.class)) {
      scenario.onActivity(activity -> {
        assertTrue(SecretSurfaces.confirm(activity, R.string.eliza_passwords_copy_confirm,
          () -> fail("A dismissed confirmation cannot copy"), cancelled::incrementAndGet));
        retired.set(SecretSurfaces.currentDismissal());
        retired.get().run();
      });
      InstrumentationRegistry.getInstrumentation().waitForIdleSync();
      assertEquals(1, cancelled.get());
      scenario.onActivity(activity -> {
        assertTrue(SecretSurfaces.confirm(activity, R.string.eliza_passwords_reveal_confirm,
          () -> fail("A dismissed confirmation cannot reveal"), cancelled::incrementAndGet));
        retired.get().run();
      });
      InstrumentationRegistry.getInstrumentation().waitForIdleSync();
      assertEquals(1, cancelled.get());
      scenario.onActivity(activity -> SecretSurfaces.currentDismissal().run());
      InstrumentationRegistry.getInstrumentation().waitForIdleSync();
      assertEquals(2, cancelled.get());
    }
  }

  // spec/os/android/passwords/vault.md, "Native secret delivery checks the current owner and original unlock"
  @Test public void capturedRetirementClosesOnlyItsOwnRevealAndConfirmation() {
    AtomicInteger cancellations = new AtomicInteger();
    Runnable accept = () -> fail("No native action was approved");
    try (var scenario = ActivityScenario.launch(ClipboardActivity.class)) {
      try {
        scenario.onActivity(activity -> {
          SecretSurfaces.dismiss();
          assertTrue(SecretSurfaces.confirm(activity, R.string.eliza_passwords_copy_confirm,
              accept, cancellations::incrementAndGet));
          SecretSurfaces.currentDismissal().run();
        });
        assertSurfaces(cancellations, 1, false);
        scenario.onActivity(activity -> {
          SecretSurfaces.reveal(activity, "Synthetic", "synthetic-reveal");
          Runnable revealRetirement = SecretSurfaces.currentDismissal();
          assertTrue(SecretSurfaces.confirm(activity, R.string.eliza_passwords_copy_confirm,
              accept, cancellations::incrementAndGet));
          revealRetirement.run();
        });
        assertSurfaces(cancellations, 1, true);
        scenario.onActivity(activity -> cancelConfirmation());
        assertSurfaces(cancellations, 2, false);
        scenario.onActivity(activity -> {
          try {
            AutoCloseable reveal = SecretSurfaces.revealOwned(activity, "Synthetic", "synthetic-owned", () -> true);
            assertTrue(SecretSurfaces.confirm(activity, R.string.eliza_passwords_copy_confirm,
                accept, cancellations::incrementAndGet));
            reveal.close();
          } catch (Exception failure) { throw new AssertionError(failure); }
        });
        assertSurfaces(cancellations, 2, true);
        scenario.onActivity(activity -> cancelConfirmation());
        assertSurfaces(cancellations, 3, false);
        scenario.onActivity(activity -> {
          assertTrue(SecretSurfaces.confirm(activity, R.string.eliza_passwords_copy_confirm,
              accept, cancellations::incrementAndGet));
          Runnable previous = SecretSurfaces.currentDismissal();
          SecretSurfaces.dismiss();
          assertTrue(SecretSurfaces.confirm(activity, R.string.eliza_passwords_copy_confirm,
              accept, cancellations::incrementAndGet));
          previous.run();
        });
        assertSurfaces(cancellations, 4, true);
        scenario.onActivity(activity -> SecretSurfaces.dismiss());
        assertSurfaces(cancellations, 5, false);
      } finally {
        scenario.onActivity(activity -> SecretSurfaces.dismiss());
        InstrumentationRegistry.getInstrumentation().waitForIdleSync();
      }
    }
  }

  // spec/os/android/passwords/vault.md, "Native secret delivery checks the current owner and original unlock"
  @Test public void stoppingAnotherActivityLeavesCurrentSecretDialogsOpen() {
    AtomicReference<Activity> previous = new AtomicReference<>();
    AtomicInteger cancellations = new AtomicInteger();
    try (var first = ActivityScenario.launch(ClipboardActivity.class)) {
      first.onActivity(previous::set);
      try (var second = ActivityScenario.launch(PasswordEditorInstrumentedTest.Host.class)) {
        try {
          second.onActivity(activity -> {
            assertNotSame(previous.get(), activity);
            SecretSurfaces.reveal(activity, "Synthetic", "synthetic-activity-owner");
            assertTrue(SecretSurfaces.confirm(activity, R.string.eliza_passwords_copy_confirm,
                () -> fail("No native action was approved"), cancellations::incrementAndGet));
            SecretSurfaces.dismiss(previous.get());
            SecretSurfaces.dismiss(null);
          });
          assertSurfaces(cancellations, 0, true);
          second.onActivity(activity -> cancelConfirmation());
          assertSurfaces(cancellations, 1, true);
          second.onActivity(activity -> SecretSurfaces.dismiss(activity));
          assertSurfaces(cancellations, 1, false);
        } finally {
          second.onActivity(activity -> SecretSurfaces.dismiss());
          InstrumentationRegistry.getInstrumentation().waitForIdleSync();
        }
      }
    }
  }

  private static void assertSurfaces(AtomicInteger cancellations, int expected, boolean visible) {
    InstrumentationRegistry.getInstrumentation().waitForIdleSync();
    assertEquals("Only captured confirmations are cancelled", expected, cancellations.get());
    assertEquals("Native surface lifetime follows the remaining dialogs", visible, PasswordSurfaces.visible());
  }

  private static void cancelConfirmation() {
    for (View root : WindowInspector.getGlobalWindowViews()) {
      View cancel = root.findViewById(android.R.id.button2);
      if (cancel == null || !cancel.isShown()) continue;
      assertTrue(cancel.performClick());
      return;
    }
    fail("The current native confirmation has no cancel button");
  }

  private static void awaitFocus(ActivityScenario<ClipboardActivity> scenario) {
    long until = SystemClock.elapsedRealtime() + 5000L;
    var focused = new AtomicBoolean();
    do {
      scenario.onActivity(activity -> focused.set(activity.hasWindowFocus()));
      if (focused.get()) return;
      SystemClock.sleep(50);
    } while (SystemClock.elapsedRealtime() < until);
    fail("Test activity never gained Android clipboard access");
  }

  public static final class ClipboardActivity extends Activity {}
}
