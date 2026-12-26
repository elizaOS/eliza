// spec/os/browser/surface/commands.md, "Story: Drive a page only as the app asks"; spec/os/browser/surface/commands.md, "Story: Keep a guarded page on the sites the app approved"
package ai.eliza.plugins.browsersurface;

import java.util.Objects;

public final class MainFrameGateJourney {
  private static int checks;

  private static void equal(Object actual, Object expected) {
    checks++;
    if (!Objects.equals(actual, expected))
      throw new AssertionError("Check " + checks + ": " + actual + " != " + expected);
  }

  public static void main(String[] args) {
    BrowserMainFrameGate gate = new BrowserMainFrameGate();
    equal(gate.admit("https://example.test/"), false);
    equal(gate.admit("javascript:alert(1)"), false);
    equal(gate.admit("file:///etc/hosts"), false);

    gate.approve("http://example.test/start");
    equal(gate.admit("http://example.test/next"), true);
    equal(gate.admit("https://example.test/upgraded"), true);
    equal(gate.admit("http://example.test:8080/other-port"), false);
    equal(gate.admit("https://other.test/"), false);
    equal(gate.redirect("https://example.test/redir"), true);
    equal(gate.redirect("https://other.test/redir"), false);

    gate.commit("https://example.test/upgraded");
    gate.settle("https://example.test/upgraded");
    equal(gate.admit("https://example.test/same-origin"), true);
    equal(gate.admit("http://example.test/downgrade"), false);
    equal(gate.redirect("https://example.test/redir"), false);

    gate.approve("https://other.test/approved");
    equal(gate.admit("https://other.test/approved"), true);
    equal(gate.admit("https://example.test/same-origin"), true);
    gate.approve("https://third.test/replaced");
    equal(gate.admit("https://other.test/approved"), false);
    equal(gate.admit("https://third.test/replaced"), true);
    gate.settle(null);
    equal(gate.admit("https://third.test/replaced"), false);
    equal(gate.admit("https://example.test/still-committed"), true);

    // A host load with no web origin supersedes an approval like any other host load, and once
    // that document commits the previous page's origin is no longer the page's own.
    gate.approve("https://other.test/again");
    equal(gate.admit("https://other.test/again"), true);
    gate.approve("about:blank");
    equal(gate.admit("https://other.test/again"), false);
    equal(gate.admit("https://example.test/still-committed"), true);
    gate.commit("about:blank");
    equal(gate.admit("https://example.test/still-committed"), false);
    System.out.println("MainFrameGateJourney checks: " + checks);
  }
}
