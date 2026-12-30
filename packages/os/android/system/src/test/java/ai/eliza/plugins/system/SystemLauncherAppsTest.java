package ai.eliza.plugins.system;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public final class SystemLauncherAppsTest {
    @Test
    public void aLabelOfOnlyUnicodeSpacesFallsBackToThePackage() {
        assertEquals("com.example.app", SystemLauncherApps.text("\u00A0\u2009", "com.example.app"));
        assertEquals("com.example.app", SystemLauncherApps.text("\u0001\u0001", "com.example.app"));
        assertEquals("com.example.app", SystemLauncherApps.text("   ", "com.example.app"));
        assertEquals("com.example.app", SystemLauncherApps.text(null, "com.example.app"));
    }

    @Test
    public void aLabelPaddedWithUnicodeSpacesIsShownTrimmed() {
        assertEquals("Eliza", SystemLauncherApps.text("\u202FEliza\u00A0", "com.example.app"));
        assertEquals("Eliza", SystemLauncherApps.text(" Eliza ", "com.example.app"));
    }
}
