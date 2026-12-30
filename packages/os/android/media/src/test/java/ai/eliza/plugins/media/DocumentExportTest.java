package ai.eliza.plugins.media;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public final class DocumentExportTest {
  @Test public void aTitleOfOnlyUnicodeSpacesFallsBack() {
    assertEquals("Note", DocumentExport.title("Note", "Untitled"));
    assertEquals("Untitled", DocumentExport.title("   ", "Untitled"));
    assertEquals("Untitled", DocumentExport.title("\u00a0\u202f", "Untitled"));
    assertEquals("Untitled", DocumentExport.title("", "Untitled"));
  }
}
