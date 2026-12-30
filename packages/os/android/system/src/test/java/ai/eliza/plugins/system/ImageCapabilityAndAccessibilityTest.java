package ai.eliza.plugins.system;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public final class ImageCapabilityAndAccessibilityTest {
    @Test
    public void imageCapabilityRequiresEveryFact() {
        assertTrue(ImageCapability.admitted(true, false, false, true, true, true));
        assertFalse(ImageCapability.admitted(false, false, false, true, true, true));
        assertFalse(ImageCapability.admitted(true, true, false, true, true, true));
        assertFalse(ImageCapability.admitted(true, false, true, true, true, true));
        assertFalse(ImageCapability.admitted(true, false, false, false, true, true));
        assertFalse(ImageCapability.admitted(true, false, false, true, false, true));
        assertFalse(ImageCapability.admitted(true, false, false, true, true, false));
    }

    @Test
    public void featureNameValidatesPackage() {
        assertEquals("ai.eliza.grace.aosp_image", ImageCapability.featureName("ai.eliza.grace"));
        assertThrows(IllegalArgumentException.class, () -> ImageCapability.featureName("bad"));
        assertThrows(IllegalArgumentException.class, () -> ImageCapability.featureName(null));
    }

    @Test
    public void firstBootAccessibilityOnlyRunsOnceOnFirstSystemBoot() {
        assertTrue(FirstBootAccessibility.shouldEnableOnFirstBoot(true, true, true, 1, false));
        assertFalse(FirstBootAccessibility.shouldEnableOnFirstBoot(false, true, true, 1, false));
        assertFalse(FirstBootAccessibility.shouldEnableOnFirstBoot(true, false, true, 1, false));
        assertFalse(FirstBootAccessibility.shouldEnableOnFirstBoot(true, true, false, 1, false));
        assertFalse(FirstBootAccessibility.shouldEnableOnFirstBoot(true, true, true, 2, false));
        assertFalse(FirstBootAccessibility.shouldEnableOnFirstBoot(true, true, true, 0, false));
        assertFalse(FirstBootAccessibility.shouldEnableOnFirstBoot(true, true, true, 1, true));
    }

    @Test
    public void appendComponentIsIdempotentAndValidatesFormat() {
        String grace = "ai.eliza.grace/ai.eliza.grace.GraceAccessibilityService";
        String other = "com.example.other/.OtherService";
        assertEquals(grace, FirstBootAccessibility.appendComponent(null, grace));
        assertEquals(grace, FirstBootAccessibility.appendComponent("   ", grace));
        assertEquals(grace, FirstBootAccessibility.appendComponent("\u00a0\u202f", grace));
        assertEquals(other + ":" + grace, FirstBootAccessibility.appendComponent(other, grace));
        assertEquals(other + ":" + grace, FirstBootAccessibility.appendComponent(other + ":" + grace, grace));
        assertTrue(FirstBootAccessibility.isValidComponent("ai.eliza.grace/.GraceAccessibilityService"));
        assertFalse(FirstBootAccessibility.isValidComponent("not-a-component"));
        assertFalse(FirstBootAccessibility.isValidComponent("ai.eliza.grace/"));
        assertThrows(IllegalArgumentException.class, () -> FirstBootAccessibility.appendComponent("", "invalid"));
    }
}
