package ai.eliza.plugins.media;

import static org.junit.Assert.assertThrows;

import java.nio.charset.StandardCharsets;
import org.junit.Test;

public final class DocumentBytesTest {
  @Test public void aDocumentNameOfOnlyUnicodeSpacesIsNoName() throws Exception {
    byte[] text = "hello".getBytes(StandardCharsets.UTF_8);
    assertThrows(IllegalArgumentException.class,
        () -> DocumentBytes.validate("\u00A0.txt", "text/plain", text));
    assertThrows(IllegalArgumentException.class,
        () -> DocumentBytes.validateOpaque("\u00A0\u202F", text));
    assertThrows(IllegalArgumentException.class,
        () -> DocumentBytes.validateOpaque("\u2003.bin", text));
    DocumentBytes.validate("notes.txt", "text/plain", text);
    DocumentBytes.validateOpaque("notes.bin", text);
  }
}
