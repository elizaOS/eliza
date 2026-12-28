/** Verifies which main-frame navigations an intercepting surface holds for the host. */
package ai.eliza.plugins.browsersurface

import ai.eliza.plugins.browsersurface.BrowserNavigationPolicy.Decision
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class BrowserNavigationPolicyTest {
    private fun decide(current: String?, target: String, mainFrame: Boolean = true) =
        BrowserNavigationPolicy.decide(current, target, mainFrame)

    @Test
    fun sameOriginNavigationsLoadByThemselves() {
        assertEquals(Decision.ALLOW, decide("https://en.wikipedia.org/wiki/Main_Page", "https://en.wikipedia.org/wiki/Paris"))
        assertEquals(Decision.ALLOW, decide("https://Example.com/a", "https://example.com/b?q=1#top"))
        assertEquals(Decision.ALLOW, decide("https://example.com/", "https://example.com:443/next"))
        assertEquals(Decision.ALLOW, decide("http://example.com/", "http://example.com:80/next"))
        assertEquals(Decision.ALLOW, decide("https://example.test/", "https://example.test/report%C2%81end"))
    }

    @Test
    fun anotherOriginWaitsForTheHost() {
        assertEquals(Decision.REQUEST, decide("https://wikipedia.org/", "https://www.wikipedia.org/"))
        assertEquals(Decision.REQUEST, decide("https://example.com/", "https://evil.example.net/"))
        assertEquals(Decision.REQUEST, decide("https://example.com/", "http://example.com/"))
        assertEquals(Decision.REQUEST, decide("https://example.com/", "https://example.com:8443/"))
        assertEquals(Decision.REQUEST, decide("https://example.com/", "https://example.com./next"))
        assertEquals(Decision.REQUEST, decide(null, "https://example.com/"))
        assertEquals(Decision.REQUEST, decide("about:blank", "https://example.com/"))
    }

    @Test
    fun nonWebAndCredentialAddressesNeverLoad() {
        for (target in listOf("javascript:alert(1)", "intent://scan/#Intent;end", "file:///data/data/app", "mailto:a@example.com",
                "tel:5550100", "data:text/html,hi", "https://user:secret@example.com/", "https:///missing-host", "not a url",
                "https://example.test/report name", "https://example.test/report\\name", "https://example.test/report\u0081end")) {
            assertEquals(target, Decision.BLOCK, decide("https://example.com/", target))
        }
    }

    @Test
    fun subframesAreNotHeld() {
        assertEquals(Decision.ALLOW, decide("https://example.com/", "https://ads.example.net/frame", mainFrame = false))
    }

    // spec/os/browser/surface/lifecycle.md, "A page flagged unsafe is a security block with no way past it, and a site without a secure version stops as insecure-only"
    private fun upgrade(url: String?, permitted: Boolean = false) = BrowserNavigationPolicy.httpsUpgrade(url, permitted)

    @Test
    fun anHttpAddressAndroidRefusesGoesToItsSecureVersionUnchangedOtherwise() {
        assertEquals("https://example.test/a?b=1#c", upgrade("http://example.test/a?b=1#c"))
        assertEquals("https://Example.test/", upgrade("HTTP://Example.test/"))
        assertEquals("https://m.example.test/home.php?ref=start", upgrade("http://m.example.test/home.php?ref=start"))
        assertEquals("example.test", BrowserNavigationPolicy.httpHost("http://Example.TEST/x"))
        assertNull(BrowserNavigationPolicy.httpHost("https://example.test/"))
        for (asWritten in listOf("https://example.test/", "http://example.test:8080/", "http://example.test:80/",
                "http://user@example.test/", "mailto:a@example.test", "not a url", null)) assertNull(asWritten, upgrade(asWritten))
        assertNull(upgrade("http://example.test/", permitted = true))
    }

    @Test
    fun anAddressThatChromiumLeavesUnescapedStillHasASecureVersion() {
        for (rest in listOf("a.test/?q=a|b", "a.test/{id}", "a.test/x^y", "a.test/50%", "my_shop.test/", "a.test", "a.test?q=1", "[2001:db8::1]/", "m\u00fcller.test/"))
            assertEquals("https://$rest", upgrade("http://$rest"))
        assertEquals("my_shop.test", BrowserNavigationPolicy.httpHost("http://my_shop.test/{id}"))
        assertEquals("xn--mller-kva.test", BrowserNavigationPolicy.httpHost("http://m\u00fcller.test/"))
        assertNull(upgrade("http://my_shop.test:8080/a|b"))
        assertNull(upgrade("http://user@my_shop.test/a|b"))
        for (nowhere in listOf("http://", "http:///a", "http://a..test/", "http://a.test\\@b.test/", "http://a b.test/"))
            assertNull(nowhere, BrowserNavigationPolicy.httpHost(nowhere))
    }

    @Test
    fun oneAddressIsTheSameHoweverChromiumWritesIt() {
        fun same(first: String?, second: String?) = BrowserNavigationPolicy.sameAddress(first, second)
        assertEquals(true, same("https://a.test", "https://a.test/"))
        assertEquals(true, same("https://A.test:443?q=a|b", "https://a.test/?q=a|b"))
        assertEquals(false, same("https://a.test/#one", "https://a.test/#two"))
        assertEquals(false, same("https://a.test/", "https://b.test/"))
        assertEquals(false, same(null, null))
        fun document(first: String?, second: String?) = BrowserNavigationPolicy.sameDocument(first, second)
        assertEquals(true, document("https://a.test/#one", "https://a.test"))
        assertEquals(false, document("https://a.test/one#top", "https://a.test/two#top"))
        assertEquals(false, document(null, null))
    }

    @Test
    fun aSecureVersionIsTriedOnceForEachLoad() {
        val upgrades = SecureUpgrades()
        fun next(url: String) = upgrades.next(url) { it == "127.0.0.1" }
        assertEquals(HttpLoad.AsWritten, next("https://a.test/"))
        assertEquals(HttpLoad.AsWritten, next("http://127.0.0.1/"))
        val first = next("http://a.test/") as HttpLoad.Securely
        assertEquals("https://a.test/", first.address)
        upgrades.started(first)
        assertEquals(HttpLoad.StopInsecure, next("http://a.test/"))
        assertEquals(HttpLoad.Securely("https://a.test/en"), next("http://a.test/en"))
        upgrades.loaded()
        assertEquals(HttpLoad.StopInsecure, next("http://a.test/"))
        upgrades.asked()
        assertEquals(first, next("http://a.test/"))
        repeat(SecureUpgrades.MOST) { upgrades.started(next("http://a.test/$it") as HttpLoad.Securely) }
        assertEquals(HttpLoad.StopMoving("https://b.test/"), next("http://b.test/"))
        assertEquals(HttpLoad.StopInsecure, next("http://a.test/0"))
        assertEquals(HttpLoad.AsWritten, next("https://b.test/"))
        upgrades.loaded()
        assertEquals(HttpLoad.Securely("https://b.test/"), next("http://b.test/"))
        assertEquals(HttpLoad.StopInsecure, next("http://a.test/0"))
        upgrades.asked()
        upgrades.started(next("http://a.test") as HttpLoad.Securely)
        for (same in listOf("http://a.test/", "http://A.TEST/", "HTTP://a.test")) assertEquals(HttpLoad.StopInsecure, next(same))
        assertEquals(HttpLoad.Securely("https://a.test/EN"), next("http://a.test/EN"))
        upgrades.started(HttpLoad.Securely("https://a.test/EN"))
        assertEquals(HttpLoad.Securely("https://a.test/en"), next("http://a.test/en"))
    }

    @Test
    fun onlyAMissingSecureServerMakesAPageInsecureOnly() {
        val upgraded = "http://a.test/" to "https://a.test/"
        fun insecure(failed: String, error: String, from: Pair<String, String>? = upgraded) = SecureUpgrades.insecureOnly(failed, error, from)
        assertEquals("http://a.test/", insecure("https://a.test/", "net::ERR_CONNECTION_REFUSED"))
        assertEquals("http://a.test/", insecure("https://a.test/", "net::ERR_SSL_PROTOCOL_ERROR"))
        assertEquals("http://a.test:81/", insecure("http://a.test:81/", "net::ERR_CLEARTEXT_NOT_PERMITTED", null))
        assertNull(insecure("https://a.test/", "net::ERR_CONNECTION_REFUSED", null))
        assertNull(insecure("https://b.test/", "net::ERR_CONNECTION_REFUSED"))
        assertNull(insecure("https://a.test/", "net::ERR_INTERNET_DISCONNECTED"))
        assertNull(insecure("https://a.test/", "net::ERR_NAME_NOT_RESOLVED"))
        assertNull(insecure("https://a.test/", "net::ERR_CERT_AUTHORITY_INVALID"))
        for (dropped in listOf("net::ERR_CONNECTION_TIMED_OUT", "net::ERR_CONNECTION_RESET", "net::ERR_CONNECTION_CLOSED",
                "net::ERR_EMPTY_RESPONSE", "net::ERR_SSL_VERSION_OR_CIPHER_MISMATCH")) {
            assertEquals(dropped, "http://a.test/", insecure("https://a.test/", dropped))
            assertNull(dropped, insecure("https://a.test/", dropped, null))
        }
        assertEquals("http://A.test", insecure("https://a.test/", "net::ERR_CONNECTION_RESET", "http://A.test" to "https://A.test"))
    }

    @Test
    fun aCertificateRefusedOnAnUpgradeIsNeverAMissingSecureVersion() {
        val upgraded = "http://a.test/shop" to "https://a.test/shop"
        for (refused in listOf("net::ERR_CERT_AUTHORITY_INVALID", "net::ERR_CERT_COMMON_NAME_INVALID", "net::ERR_CERT_DATE_INVALID"))
            assertNull(refused, SecureUpgrades.insecureOnly("https://a.test/shop", refused, upgraded))
        assertNull(SecureUpgrades.insecureOnly("https://login.a.test/", "net::ERR_CONNECTION_REFUSED", upgraded))
    }

    // spec/os/browser/surface/commands.md, "A page on an intercepting surface reaches another origin only through a load the app asked for, and a held navigation is reported and changes nothing"
    @Test
    fun internationalizedDomainsKeepSameOriginAndStopUpgradeLoops() {
        assertEquals(Decision.ALLOW, decide("https://m\u00fcller.test/a", "https://m\u00fcller.test/b"))
        assertEquals(Decision.ALLOW, decide("https://m\u00fcller.test/a", "https://xn--mller-kva.test/b"))
        assertEquals(Decision.REQUEST, decide("https://m\u00fcller.test/a", "https://other.test/b"))
        assertEquals(true, BrowserNavigationPolicy.sameAddress("https://m\u00fcller.test", "https://m\u00fcller.test/"))
        assertEquals(true, BrowserNavigationPolicy.sameAddress("https://m\u00fcller.test/", "https://M\u00dcLLER.TEST/"))
        assertEquals(true, BrowserNavigationPolicy.sameAddress("https://m\u00fcller.test/", "https://xn--mller-kva.test/"))
        val upgrades = SecureUpgrades()
        val first = upgrades.next("http://m\u00fcller.test") { false } as HttpLoad.Securely
        upgrades.started(first)
        for (same in listOf("http://m\u00fcller.test/", "http://M\u00dcLLER.TEST/", "http://xn--mller-kva.test/"))
            assertEquals(same, HttpLoad.StopInsecure, upgrades.next(same) { false })
    }

    @Test
    fun aGuardedPageIsCheckedAtTheSecureVersionOfTheAddressItMovesTo() {
        fun moves(target: String) = decide("https://a.test/", SecureUpgrades.secureVersion(target) { false } ?: target)
        assertEquals(Decision.ALLOW, moves("http://a.test/next"))
        assertEquals(Decision.REQUEST, moves("http://b.test/"))
        assertEquals(Decision.REQUEST, moves("http://a.test:8080/"))
        assertNull(SecureUpgrades.secureVersion("http://a.test/") { true })
    }
}
