package ai.eliza.plugins.browsersurface;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public class BrowserSessionPolicyTest {
    @Test public void aTitlePaddedWithUnicodeSpacesIsTrimmedLikeAsciiPadding() {
        assertEquals("Hello", BrowserSessionPolicy.title("\u00A0Hello\u202F"));
        assertEquals("Hello", BrowserSessionPolicy.title("\u0001Hello\u0001"));
        assertEquals("Hello", BrowserSessionPolicy.title("  Hello  "));
        assertEquals("", BrowserSessionPolicy.title("\u00A0\u2009"));
    }

    @Test public void c1AndLineSeparatorControlsBecomeSpacesLikeOtherControls() {
        assertEquals("Hello World", BrowserSessionPolicy.title("\u0085Hello\u2028World\u009F"));
        assertEquals("Hello World", BrowserSessionPolicy.title("Hello\nWorld"));
    }
}
