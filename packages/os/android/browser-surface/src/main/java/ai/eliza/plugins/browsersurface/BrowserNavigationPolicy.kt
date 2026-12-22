/**
 * Which main-frame navigations an intercepting surface lets the page make by itself.
 *
 * A host that checks every address before it is shown (a blacklist, a look-alike check)
 * opts a surface into interception. The page may then move within its own origin; a
 * navigation to another origin, a cross-origin redirect included, is cancelled before any
 * request and handed to the host, which loads it with `navigate()` once its check allows it.
 * Non-web schemes and addresses carrying credentials are refused in this callback.
 * POST submissions and subframes are outside this handoff. Pure JVM; no Android types.
 */
package ai.eliza.plugins.browsersurface

import java.net.URI
import java.net.URISyntaxException

object BrowserNavigationPolicy {
    enum class Decision {
        /** The page may load it: same origin, or not a main frame. */
        ALLOW,

        /** Cancel it and ask the host, which navigates once its own check allows the address. */
        REQUEST,

        /** Cancel it: not an http(s) address, or one with embedded credentials. */
        BLOCK,
    }

    fun decide(
        current: String?,
        target: String,
        mainFrame: Boolean,
    ): Decision {
        if (!mainFrame) return Decision.ALLOW
        val next = BrowserWebOrigin.of(target) ?: return Decision.BLOCK
        val from = BrowserWebOrigin.of(current) ?: return Decision.REQUEST
        return if (from == next) Decision.ALLOW else Decision.REQUEST
    }

    fun httpHost(url: String?): String? = httpAddress(url)?.host?.lowercase()

    fun httpsUpgrade(url: String?, cleartextPermitted: Boolean): String? {
        val address = httpAddress(url) ?: return null
        if (cleartextPermitted || address.rawUserInfo != null || address.port != -1) return null
        return "https" + url!!.substring(url.indexOf(':'))
    }

    private fun httpAddress(url: String?): URI? = try {
        url?.let(::URI)?.takeIf { "http".equals(it.scheme, ignoreCase = true) && it.host != null }
    } catch (error: URISyntaxException) {
        null
    }
}

// spec/os/browser/surface/lifecycle.md, "A page flagged unsafe is a security block with no way past it, and a site without a secure version stops as insecure-only"
sealed interface HttpLoad {
    data object AsWritten : HttpLoad

    data class Securely(val address: String) : HttpLoad

    data object StopInsecure : HttpLoad
}

class SecureUpgrades {
    private val tried = HashSet<String>()

    fun restart() = tried.clear()

    fun next(url: String, cleartextPermitted: (String) -> Boolean): HttpLoad {
        val host = BrowserNavigationPolicy.httpHost(url) ?: return HttpLoad.AsWritten
        val secure = BrowserNavigationPolicy.httpsUpgrade(url, cleartextPermitted(host)) ?: return HttpLoad.AsWritten
        return if (secure in tried || tried.size >= MOST) HttpLoad.StopInsecure else HttpLoad.Securely(secure)
    }

    fun started(load: HttpLoad.Securely) {
        tried.add(load.address)
    }

    companion object {
        const val MOST = 5
        private val NO_SECURE_SERVER = setOf("net::ERR_CONNECTION_REFUSED", "net::ERR_SSL_PROTOCOL_ERROR", "net::ERR_SSL_VERSION_OR_CIPHER_MISMATCH")

        fun insecureOnly(failed: String, error: String, upgraded: Pair<String, String>?): String? = when {
            BrowserNavigationPolicy.httpHost(failed) != null && error == "net::ERR_CLEARTEXT_NOT_PERMITTED" -> failed
            upgraded?.second == failed && error in NO_SECURE_SERVER -> upgraded.first
            else -> null
        }
    }
}
