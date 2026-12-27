package ai.eliza.plugins.passwords;

import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.view.inspector.WindowInspector;
import android.widget.EditText;
import androidx.test.core.app.ActivityScenario;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.Test;
import static org.junit.Assert.*;

/** Synthetic UI grants only: exercises real native views/cancellation, never opens a vault key. */
public final class PasswordEditorInstrumentedTest {
  public static final class Host extends android.app.Activity {}
  private static void fields(View view, List<EditText> found) {
    if (view instanceof EditText) found.add((EditText) view);
    if (view instanceof ViewGroup) {
      ViewGroup group = (ViewGroup) view;
      for (int i = 0; i < group.getChildCount(); i++) fields(group.getChildAt(i), found);
    }
  }

  private enum Withdrawal { LOCK, REPLACED, REPLACED_WITH_BLANK_NUMBER, UNAVAILABLE_WITH_BLANK_MONTH }

  // spec/os/android/passwords/vault.md, "A native card editor saves only for its original unlock and owner"; spec/os/android/passwords/vault.md, "A card security code is kept, asked for and filled only when the host opts in"
  @Test public void cardEditorWithdrawsTheWholeDraftOnOwnerReplacementOrLock() {
    for (Withdrawal withdrawal : Withdrawal.values()) {
      Object owner = new Object();
      AtomicBoolean current = new AtomicBoolean(true);
      AtomicInteger checks = new AtomicInteger();
      AtomicInteger cancelled = new AtomicInteger();
      try (var scenario = ActivityScenario.launch(Host.class)) {
        scenario.onActivity(activity -> {
          try {
            var vault = PasswordVaultAccess.get(activity);
            vault.lock();
            long ticket = vault.begin();
            assertTrue(vault.complete(ticket, true));
            CardEditor.open(activity, vault, ticket, PasswordEditorPolicy.CREATE, owner, () -> {
              assertTrue(Thread.holdsLock(vault));
              assertTrue(Thread.holdsLock(owner));
              checks.incrementAndGet();
              if (!current.get() && withdrawal == Withdrawal.UNAVAILABLE_WITH_BLANK_MONTH) throw new IllegalStateException();
              return current.get();
            }, new CardEditor.Result() {
              @Override public void saved(String id, long revision) { fail("Retired edit saved"); }
              @Override public void cancelled() {
                assertFalse(Thread.holdsLock(vault));
                assertFalse(Thread.holdsLock(owner));
                cancelled.incrementAndGet();
              }
            });
          } catch (Exception failure) { throw new AssertionError(failure); }
        });
        androidx.test.platform.app.InstrumentationRegistry.getInstrumentation().waitForIdleSync();
        scenario.onActivity(activity -> {
          try {
            var vault = PasswordVaultAccess.get(activity);
            long version = vault.useCards(store -> store.mutationVersion());
            List<EditText> drafts = new ArrayList<>();
            View save = null;
            for (View root : WindowInspector.getGlobalWindowViews()) {
              List<EditText> candidate = new ArrayList<>();
              fields(root, candidate);
              if (candidate.size() != 10) continue;
              var params = (WindowManager.LayoutParams) root.getLayoutParams();
              assertTrue((params.flags & WindowManager.LayoutParams.FLAG_SECURE) != 0);
              drafts.addAll(candidate);
              save = root.findViewById(android.R.id.button1);
            }
            assertNotNull(save);
            assertEquals(10, drafts.size());
            for (EditText field : drafts)
              assertNotEquals(activity.getString(R.string.eliza_passwords_card_editor_cvv), field.getContentDescription().toString());
            for (EditText field : drafts) field.setText("1");
            drafts.get(4).setText("2038");
            if (withdrawal == Withdrawal.REPLACED_WITH_BLANK_NUMBER || withdrawal == Withdrawal.UNAVAILABLE_WITH_BLANK_MONTH) {
              drafts.get(withdrawal == Withdrawal.REPLACED_WITH_BLANK_NUMBER ? 1 : 3).setText("");
              assertTrue(save.performClick());
              assertEquals(0, cancelled.get());
              assertEquals("1", drafts.get(0).getText().toString());
              assertEquals(version, vault.useCards(store -> store.mutationVersion()).longValue());
            }
            int before = checks.get();
            assertTrue(before > 0);
            if (withdrawal == Withdrawal.LOCK) {
              vault.lock();
            } else {
              synchronized (owner) { current.set(false); }
              assertTrue(save.performClick());
              assertTrue(checks.get() > before);
              assertEquals(1, cancelled.get());
              assertEquals(version, vault.useCards(store -> store.mutationVersion()).longValue());
              vault.lock();
            }
            assertEquals(1, cancelled.get());
            for (EditText field : drafts) assertEquals("", field.getText().toString());
          } catch (Exception failure) { throw new AssertionError(failure); }
        });
      }
      assertEquals(1, cancelled.get());
    }
  }

  private static List<String> shown(int boxes) {
    for (View root : WindowInspector.getGlobalWindowViews()) {
      List<EditText> candidate = new ArrayList<>(); fields(root, candidate);
      if (candidate.size() != boxes) continue;
      List<String> texts = new ArrayList<>();
      for (EditText field : candidate) texts.add(field.getText().toString());
      return texts;
    }
    throw new AssertionError("The editor did not open");
  }

  private static List<String> opened(android.app.Activity activity, long ticket, EditorDrafts.Kind kind, String reference) throws Exception {
    PasswordVaultAccess access = PasswordVaultAccess.get(activity);
    var request = PasswordEditorPolicy.admit(List.of("draft").iterator(), null, null, reference);
    if (kind == EditorDrafts.Kind.CARD_NUMBER) {
      CardEditor.open(activity, access, ticket, request, new Object(), () -> true, new CardEditor.Result() {
        public void saved(String id, long revision) { fail("No save requested"); }
        public void cancelled() {}
      });
      try { return shown(10); } finally { CardEditor.dismiss(); }
    }
    PasswordEditor.open(activity, access, ticket, request, new PasswordEditor.Result() {
      public void saved(String id, long revision) { fail("No save requested"); }
      public void cancelled() {}
    });
    try { return shown(4); } finally { PasswordEditor.dismiss(); }
  }

  private static long unlock(PasswordVaultAccess access) {
    long ticket = access.begin();
    assertTrue(access.complete(ticket, true));
    return ticket;
  }

  // spec/os/android/passwords/vault.md, "A held draft opens one editor once and expires"
  @Test public void aHeldDraftFillsOneEditorAndALockErasesIt() {
    try (ActivityScenario<Host> scenario = ActivityScenario.launch(Host.class)) {
      scenario.onActivity(activity -> {
        try {
          PasswordVaultAccess access = PasswordVaultAccess.get(activity);
          for (EditorDrafts.Kind kind : EditorDrafts.Kind.values()) {
            boolean card = kind == EditorDrafts.Kind.CARD_NUMBER;
            String value = card ? "4242424242424242" : "synthetic-draft";
            List<String> empty = java.util.Collections.nCopies(card ? 10 : 4, "");
            List<String> filled = new ArrayList<>(empty);
            filled.set(card ? 1 : 3, value);
            EditorDrafts.Kind other = card ? EditorDrafts.Kind.PASSWORD : EditorDrafts.Kind.CARD_NUMBER;

            long ticket = unlock(access);
            String held = access.holdEditorDraft(kind, value.toCharArray(), () -> true);
            assertEquals(filled, opened(activity, ticket, kind, held));
            assertEquals(empty, opened(activity, ticket, kind, held));
            String mistaken = access.holdEditorDraft(other, value.toCharArray(), () -> true);
            assertEquals(empty, opened(activity, ticket, kind, mistaken));
            String retired = access.holdEditorDraft(kind, value.toCharArray(), () -> false);
            assertEquals(empty, opened(activity, ticket, kind, retired));

            String erased = access.holdEditorDraft(kind, value.toCharArray(), () -> true);
            access.lock();
            assertEquals(empty, opened(activity, unlock(access), kind, erased));
          }
        } catch (Exception failure) { throw new AssertionError(failure); }
      });
    }
  }

  // spec/os/android/passwords/vault.md, "A held draft opens one editor once and expires"
  @Test public void aHeldDraftOutlastsAnUnlockPromptUnlessThePromptFails() {
    try (ActivityScenario<Host> scenario = ActivityScenario.launch(Host.class)) {
      scenario.onActivity(activity -> {
        try {
          PasswordVaultAccess access = PasswordVaultAccess.get(activity);
          for (EditorDrafts.Kind kind : EditorDrafts.Kind.values()) {
            access.lock();
            String held = access.holdEditorDraft(kind, "4242424242424242".toCharArray(), () -> true);
            long prompt = access.begin();
            assertTrue(access.pending());
            assertTrue(access.complete(prompt, true));
            assertTrue(opened(activity, prompt, kind, held).contains("4242424242424242"));

            access.lock();
            String abandoned = access.holdEditorDraft(kind, "4242424242424242".toCharArray(), () -> true);
            access.lock(access.begin());
            assertFalse(opened(activity, unlock(access), kind, abandoned).contains("4242424242424242"));
          }
        } catch (Exception failure) { throw new AssertionError(failure); }
      });
    }
  }

  @Test public void editorProtectsDraftsRejectsOverlapAndClearsOnStop() throws Exception {
    AtomicInteger cancellations = new AtomicInteger();
    List<EditText> drafts = new ArrayList<>();
    try (ActivityScenario<Host> scenario = ActivityScenario.launch(Host.class)) {
      scenario.onActivity(activity -> {
        try {
          PasswordVaultAccess access = PasswordVaultAccess.get(activity);
          Thread retirement = new Thread(() -> access.lockAndDismiss(false));
          retirement.start();
          retirement.join();
          PasswordEditor.Result result = new PasswordEditor.Result() {
            public void saved(String id, long revision) { fail("No save requested"); }
            public void cancelled() { cancellations.incrementAndGet(); }
          };
          try { PasswordEditor.open(activity, access, access.ticket(), result); fail("Locked editor admitted"); }
          catch (PasswordVaultAccess.Locked expected) {}
          long ticket = access.begin(); assertTrue(access.complete(ticket, true));
          PasswordEditor.open(activity, access, ticket, result);
          try { PasswordEditor.open(activity, access, ticket, result); fail("Overlapping editor admitted"); }
          catch (PasswordEditor.Busy expected) {}
          for (View root : WindowInspector.getGlobalWindowViews()) {
            List<EditText> candidate = new ArrayList<>(); fields(root, candidate);
            if (candidate.size() != 4) continue;
            WindowManager.LayoutParams layout = (WindowManager.LayoutParams) root.getLayoutParams();
            assertTrue((layout.flags & WindowManager.LayoutParams.FLAG_SECURE) != 0);
            drafts.addAll(candidate);
          }
          assertEquals(4, drafts.size());
          for (EditText draft : drafts) {
            assertFalse(draft.isSaveEnabled());
            assertFalse(draft.isSaveFromParentEnabled());
            assertTrue(draft.getFilterTouchesWhenObscured());
            assertEquals(View.IMPORTANT_FOR_AUTOFILL_NO, draft.getImportantForAutofill());
            draft.setText("synthetic-editor-canary");
          }
          EditText secret = drafts.get(3);
          assertTrue("Password remains masked after single-line configuration", secret.getTransformationMethod() instanceof android.text.method.PasswordTransformationMethod);
          secret.getText().replace(0, secret.length(), "x".repeat(16385));
          assertEquals("An oversize replacement never truncates or changes the original", "synthetic-editor-canary", secret.getText().toString());
          secret.selectAll();
          assertFalse("Secret copy is unavailable", secret.onTextContextMenuItem(android.R.id.copy));
          assertFalse("Secret cut is unavailable", secret.onTextContextMenuItem(android.R.id.cut));
        } catch (Exception failure) { throw new AssertionError(failure); }
      });
      androidx.test.platform.app.InstrumentationRegistry.getInstrumentation().waitForIdleSync();
      scenario.onActivity(activity -> assertNotNull("Oversize edit shows an error", drafts.get(3).getError()));
      assertEquals(0, cancellations.get());
      scenario.moveToState(androidx.lifecycle.Lifecycle.State.CREATED);
      assertEquals(1, cancellations.get());
      for (EditText draft : drafts) assertEquals("", draft.getText().toString());
      scenario.moveToState(androidx.lifecycle.Lifecycle.State.RESUMED);
      assertEquals(1, cancellations.get());
    }
  }
}
