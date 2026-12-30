package ai.eliza.os.agent;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.fail;

import org.junit.Test;

public final class AgentDirectoriesTest {
    @Test
    public void anAccountIdOfOnlyUnicodeSpacesIsNoId() {
        expectRefused("\u00A0\u2003", "org-1");
        expectRefused("user-1", "\u202F\u2009");
        expectRefused("   ", "org-1");
        expectRefused("\u0007", "org-1");
        expectRefused(null, "org-1");
        expectRefused("user\n1", "org-1");
    }

    @Test
    public void realAccountIdsStillDigest() {
        assertEquals(
            AgentDirectories.accountDigest("user-1", "org-1"),
            AgentDirectories.accountDigest("user-1", "org-1"));
        assertNotEquals(
            AgentDirectories.accountDigest("user-1", "org-1"),
            AgentDirectories.accountDigest("user-2", "org-1"));
    }

    private static void expectRefused(String userId, String organizationId) {
        try {
            AgentDirectories.accountDigest(userId, organizationId);
            fail("blank account id was admitted");
        } catch (IllegalArgumentException expected) {
            // refused
        }
    }
}
