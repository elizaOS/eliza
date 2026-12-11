package ai.eliza.plugins.passwords;

import androidx.test.core.app.ActivityScenario;
import androidx.test.platform.app.InstrumentationRegistry;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;
import static org.junit.Assert.*;
import static org.junit.Assume.assumeFalse;

/** Synthetic pending challenges only: no biometric prompt is shown and no vault key is opened. */
public final class PasswordUnlockInstrumentedTest {
  @Test public void stoppingAfterLegacyApprovalCancelsInsteadOfWedgingTheTicket() throws Exception {
    var access = PasswordVaultAccess.get(
        InstrumentationRegistry.getInstrumentation().getTargetContext());
    try (var scenario = ActivityScenario.launch(PasswordEditorInstrumentedTest.Host.class)) {
      scenario.onActivity(activity -> {
        access.lock();
        long ticket = access.begin();
        assertTrue(ticket != 0);
        AtomicReference<String> failure = new AtomicReference<>();
        var pending = new PasswordUnlock.Pending(activity, access, ticket,
            new PasswordUnlock.Result() {
              public void unlocked(long granted) { fail("Stopped approval unlocked"); }
              public void failed(String code) { failure.set(code); }
            });
        try {
          pending.legacyApproved = true;
          assertEquals(0, access.begin());
          pending.onActivityStopped(activity);
          assertEquals("cancelled", failure.get());
          long next = access.begin();
          assertTrue("Pending ticket stayed wedged after stop", next != 0);
        } finally {
          pending.complete(false, "cancelled");
          access.lock();
        }
      });
    }
  }

  @Test public void timedCustodyCompletionFailureReportsUnavailableAndCannotThrow() throws Exception {
    var access = PasswordVaultAccess.get(
        InstrumentationRegistry.getInstrumentation().getTargetContext());
    assumeFalse(access.deviceUnlockedCustody());
    try (var scenario = ActivityScenario.launch(PasswordEditorInstrumentedTest.Host.class)) {
      scenario.onActivity(activity -> {
        access.lock();
        long ticket = access.begin();
        assertTrue(ticket != 0);
        AtomicReference<String> failure = new AtomicReference<>();
        var pending = new PasswordUnlock.Pending(activity, access, ticket,
            new PasswordUnlock.Result() {
              public void unlocked(long granted) { throw new RuntimeException("synthetic"); }
              public void failed(String code) { failure.set(code); }
            });
        try {
          pending.complete(true, "cancelled");
          assertEquals("unavailable", failure.get());
          long next = access.begin();
          assertTrue(next != 0);
          var throwing = new PasswordUnlock.Pending(activity, access, next,
              new PasswordUnlock.Result() {
                public void unlocked(long granted) { throw new RuntimeException("synthetic"); }
                public void failed(String code) { throw new RuntimeException("synthetic"); }
              });
          try {
            throwing.complete(true, "cancelled");
          } finally {
            throwing.complete(false, "cancelled");
          }
          assertTrue(access.begin() != 0);
        } finally {
          pending.complete(false, "cancelled");
          access.lock();
        }
      });
    }
  }
}
