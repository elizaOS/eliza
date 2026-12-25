package ai.eliza.plugins.notifications;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;

import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = {29, 36}, manifest = Config.NONE)
public final class NativeNotificationWireTest {
  private static final String ID = "123e4567-e89b-12d3-a456-426614174000";
  private static final String EPOCH = "123e4567-e89b-42d3-a456-426614174001";

  private static String frame(String notice, boolean removed) {
    return "{\"type\":\"agent_event\",\"stream\":\"notification\",\"payload\":{"
        + "\"type\":\"notification_update\",\"removed\":" + removed
        + ",\"notification\":" + notice + "}}";
  }

  @Test public void removedLegacyNoticeWithExplicitNullEpochStillWithdraws() throws Exception {
    // A legacy (non-native) notice serialises nativeEpoch as JSON null, not absent.
    // Android's optString would read that back as the string "null".
    NativeNotificationWire.Withdrawal withdrawn = NativeNotificationWire.withdrawal(
        frame("{\"id\":\"" + ID + "\",\"nativeEpoch\":null}", true));
    assertEquals(ID, withdrawn.id());
    assertNull(withdrawn.nativeEpoch());
  }

  @Test public void readLegacyNoticeWithExplicitNullEpochIsNotAWithdrawal() throws Exception {
    assertNull(NativeNotificationWire.withdrawal(
        frame("{\"id\":\"" + ID + "\",\"nativeEpoch\":null,\"readAt\":123}", false)));
  }

  @Test public void absentAndPresentEpochsAreUnchanged() throws Exception {
    assertEquals(ID, NativeNotificationWire.withdrawal(
        frame("{\"id\":\"" + ID + "\"}", true)).id());
    NativeNotificationWire.Withdrawal withdrawn = NativeNotificationWire.withdrawal(
        frame("{\"id\":\"" + ID + "\",\"nativeEpoch\":\"" + EPOCH + "\",\"readAt\":123}", false));
    assertEquals(ID, withdrawn.id());
    assertEquals(EPOCH, withdrawn.nativeEpoch());
  }

  @Test public void malformedEpochIsStillRefused() {
    assertThrows(IllegalArgumentException.class, () -> NativeNotificationWire.withdrawal(
        frame("{\"id\":\"" + ID + "\",\"nativeEpoch\":\"not-a-uuid\"}", true)));
  }
}
