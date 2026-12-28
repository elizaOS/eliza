// spec/os/browser/tabHost/reading.md, "Story: Read only the page I am looking at"; spec/os/browser/tabHost/reading.md, "Only a nonblank excerpt of at most 5,000 units from the current lease reaches the person"
package ai.eliza.plugins.browsersurface;

public final class PageReadingProgram {
  public static void main(String[] args) {
    System.out.print(BrowserPageReading.sensitiveUrl(args[0]) ? BrowserPageReading.SENSITIVE_PAGE : BrowserPageReading.EXTRACT);
  }
}
