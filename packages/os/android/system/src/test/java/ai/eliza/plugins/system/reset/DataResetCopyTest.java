package ai.eliza.plugins.system.reset;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import org.junit.Test;

public final class DataResetCopyTest {
    @Test
    public void aProductNameOfOnlyUnicodeSpacesIsNoName() {
        assertThrows(IllegalArgumentException.class, () -> DataResetCopy.forProduct("\u00A0\u2009"));
        assertThrows(IllegalArgumentException.class, () -> DataResetCopy.forProduct("\u0001\u0001"));
        assertThrows(IllegalArgumentException.class, () -> DataResetCopy.forProduct("   "));
        assertThrows(IllegalArgumentException.class, () -> DataResetCopy.forProduct(null));
    }

    @Test
    public void aProductNamePaddedWithUnicodeSpacesIsStoredTrimmed() {
        assertEquals("Reset Eliza data?", DataResetCopy.forProduct("\u202FEliza\u00A0").build().reviewTitle);
        assertEquals("Reset Eliza data?", DataResetCopy.forProduct(" Eliza ").build().reviewTitle);
    }
}
