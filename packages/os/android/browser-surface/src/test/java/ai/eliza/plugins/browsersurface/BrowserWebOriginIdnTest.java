package ai.eliza.plugins.browsersurface;

import static org.junit.Assert.*;

import org.junit.Test;

public class BrowserWebOriginIdnTest {
  @Test public void internationalizedDomainsCanonicalizeToPunycodeOrigin() {
    assertEquals("https://xn--mller-kva.test", BrowserWebOrigin.of("https://m\u00fcller.test/path?q=1#top"));
    assertEquals("https://xn--mller-kva.test", BrowserWebOrigin.of("https://M\u00dcLLER.TEST:443/"));
    assertEquals("https://xn--mller-kva.test:8443", BrowserWebOrigin.of("https://m\u00fcller.test:8443/"));
    assertEquals("http://xn--mller-kva.test", BrowserWebOrigin.of("http://m\u00fcller.test:80/"));
    assertEquals("https://xn--mller-kva.test", BrowserWebOrigin.blobOwner("blob:https://m\u00fcller.test/1234"));
    assertTrue(BrowserWebOrigin.sameOrigin("https://m\u00fcller.test/a", "https://xn--mller-kva.test/b"));
    assertEquals("xn--mller-kva.test", BrowserWebOrigin.host("https://m\u00fcller.test/a"));
  }

  @Test public void withinSiteMatchesInternationalizedSiteAndSubdomains() {
    assertTrue(BrowserWebOrigin.withinSite("https://m\u00fcller.test/", "m\u00fcller.test"));
    assertTrue(BrowserWebOrigin.withinSite("https://sub.m\u00fcller.test/", "M\u00dcLLER.TEST"));
    assertTrue(BrowserWebOrigin.withinSite("https://sub.xn--mller-kva.test/", "m\u00fcller.test"));
    assertTrue(BrowserWebOrigin.withinSite("https://sub.m\u00fcller.test/", "xn--mller-kva.test"));
    assertFalse(BrowserWebOrigin.withinSite("https://evilm\u00fcller.test/", "m\u00fcller.test"));
  }

  @Test public void malformedAndSpoofingNonAsciiHostsAreRejected() {
    assertNull(BrowserWebOrigin.of("https://a\uFF0Fb.test/"));
    assertNull(BrowserWebOrigin.of("https://a\uFF20b.test/"));
    assertNull(BrowserWebOrigin.of("https://a\uFF3Cb.test/"));
    assertNull(BrowserWebOrigin.of("https://\u00AD.test/"));
    assertNull(BrowserWebOrigin.of("https://m\u00fcller..test/"));
    assertNull(BrowserWebOrigin.of("https://-m\u00fcller.test/"));
    assertNull(BrowserWebOrigin.of("https://[m\u00fcller]/"));
    assertFalse(BrowserWebOrigin.withinSite("https://m\u00fcller.test/", "a\uFF0Fb.test"));
  }
}
