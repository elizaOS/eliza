package ai.eliza.plugins.messages;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.fail;

import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import org.junit.Test;

public final class SmsRoleConfigurationTest {
    public static final class Receiver extends BroadcastReceiver {
        @Override public void onReceive(Context context, Intent intent) {}
    }

    @Test
    public void aChannelNameOfOnlyUnicodeSpacesIsNoName() {
        expectRefused("\u00A0\u2003");
        expectRefused("\u202F\u2009");
        expectRefused("   ");
        expectRefused("\u0007");
        expectRefused(null);
    }

    @Test
    public void aRealChannelNameIsKept() {
        assertEquals("Messages", config("Messages").channelName);
    }

    private static SmsRoleConfiguration config(String channelName) {
        SmsTelephonyConfiguration telephony = new SmsTelephonyConfiguration(
            "notices", null, "notices", "notice.sent", "notice.delivered", "notice",
            "operation", "index", "notice.feature", Receiver.class,
            app -> true, app -> { throw new AssertionError("no journal"); });
        return new SmsRoleConfiguration(telephony, "notices", channelName, 1,
            "notice.download", "notice.response", "notice.files",
            Receiver.class, Activity.class, Activity.class);
    }

    private static void expectRefused(String channelName) {
        try {
            config(channelName);
            fail("blank channel name was admitted");
        } catch (IllegalArgumentException expected) {
            // refused
        }
    }
}
