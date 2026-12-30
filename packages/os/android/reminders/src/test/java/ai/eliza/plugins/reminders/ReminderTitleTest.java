package ai.eliza.plugins.reminders;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class ReminderTitleTest {
    @Test public void aTitleOfOnlyUnicodeSpacesIsNoTitle() {
        assertTrue(ReminderStore.trimTitle("\u00A0\u2003\u202F").isEmpty());
        assertEquals("Dentist", ReminderStore.trimTitle("\u202FDentist\u00A0"));
        assertEquals("Call Sam", ReminderStore.trimTitle("  Call Sam  "));
        assertTrue(ReminderStore.trimTitle("\u0000\u0007\u001B").isEmpty());
        assertEquals("Dentist", ReminderStore.trimTitle("\u0000Dentist\u0085"));
    }
}
