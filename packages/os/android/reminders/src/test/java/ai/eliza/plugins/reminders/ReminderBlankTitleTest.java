package ai.eliza.plugins.reminders;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class ReminderBlankTitleTest {
    @Test public void aTitleOfOnlyUnicodeSpacesIsBlank() {
        assertTrue(ReminderStore.blankTitle("\u00A0\u2003"));
        assertTrue(ReminderStore.blankTitle("\u202F\u2009"));
        assertTrue(ReminderStore.blankTitle("  "));
        assertTrue(ReminderStore.blankTitle("\u0007"));
        assertEquals("Dentist", ReminderStore.trimUnicodeSpaces("\u0007Dentist\u001B"));
        assertFalse(ReminderStore.blankTitle("Dentist"));
        assertEquals("Dentist", ReminderStore.trimUnicodeSpaces("\u202FDentist\u00A0"));
        assertEquals("Call Sam", ReminderStore.trimUnicodeSpaces("  Call Sam  "));
    }
}
