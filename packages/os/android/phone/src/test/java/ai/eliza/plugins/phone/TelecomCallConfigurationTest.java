package ai.eliza.plugins.phone;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.fail;

import android.app.Activity;
import org.junit.Test;

public final class TelecomCallConfigurationTest {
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
        TelecomCallConfiguration config =
            new TelecomCallConfiguration("calls", "Calls", "eliza", Activity.class, 1);
        assertEquals("Calls", config.channelName);
    }

    private static void expectRefused(String channelName) {
        try {
            new TelecomCallConfiguration("calls", channelName, "eliza", Activity.class, 1);
            fail("blank channel name was admitted");
        } catch (IllegalArgumentException expected) {
            // refused
        }
    }
}
