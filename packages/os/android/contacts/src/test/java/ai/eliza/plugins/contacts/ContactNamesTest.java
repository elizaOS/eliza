package ai.eliza.plugins.contacts;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import org.junit.Test;

public class ContactNamesTest {
 @Test public void aNameOfOnlyUnicodeSpacesIsNoName() {
  assertNull(ContactNames.displayName("\u00A0\u2009"));
  assertNull(ContactNames.displayName("\u0001\u0001"));
  assertNull(ContactNames.displayName("   "));
  assertNull(ContactNames.displayName(null));
 }

 @Test public void aNamePaddedWithUnicodeSpacesIsShownTrimmed() {
  assertEquals("Alice", ContactNames.displayName("\u202FAlice\u00A0"));
  assertEquals("Alice", ContactNames.displayName(" Alice "));
 }
}
