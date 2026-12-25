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

import java.net.IDN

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

    fun httpHost(url: String?): String? = server("http", url)?.host

    fun httpsHost(url: String?): String? = server("https", url)?.host

    fun httpsUpgrade(url: String?, cleartextPermitted: Boolean): String? {
        val server = server("http", url) ?: return null
        if (cleartextPermitted || server.userInfo || server.port) return null
        return "https" + url!!.substring(url.indexOf(':'))
    }

    fun sameAddress(first: String?, second: String?): Boolean =
        first != null && second != null &&
            (first == second || (BrowserWebOrigin.sameOrigin(first, second) && afterServer(first) == afterServer(second)))

    fun sameDocument(first: String?, second: String?): Boolean =
        sameAddress(first?.substringBefore('#'), second?.substringBefore('#'))

    private class Server(val host: String, val port: Boolean, val userInfo: Boolean)

    private fun serverEnd(url: String): Int =
        url.indexOfAny(charArrayOf('/', '?', '#'), url.indexOf("://") + 3).let { if (it < 0) url.length else it }

    private fun afterServer(url: String): String = url.substring(serverEnd(url)).let { if (it.startsWith("/")) it else "/$it" }

    private fun server(scheme: String, url: String?): Server? {
        if (url == null || !url.startsWith("$scheme://", ignoreCase = true)) return null
        val authority = url.substring(scheme.length + 3, serverEnd(url))
        if (authority.any { it == '\\' || it.isISOControl() || it.isWhitespace() }) return null
        val address = authority.substringAfterLast('@')
        val portAt = address.indexOf(':', address.lastIndexOf(']') + 1)
        val name = if (portAt < 0) address else address.substring(0, portAt)
        val host = try {
            IDN.toASCII(name).lowercase()
        } catch (error: IllegalArgumentException) {
            return null
        }
        if (host.isEmpty()) return null
        return Server(host, portAt in 0 until address.length - 1, authority.length != address.length)
    }
}

// spec/os/browser/surface/lifecycle.md, "A page flagged unsafe is a security block with no way past it, and a site without a secure version stops as insecure-only"
sealed interface HttpLoad {
    data object AsWritten : HttpLoad

    data class Securely(val address: String) : HttpLoad

    data object StopInsecure : HttpLoad

    data class StopMoving(val address: String) : HttpLoad
}

class SecureUpgrades {
    private val tried = HashSet<String>()
    private var sinceLoaded = 0

    fun asked() {
        tried.clear()
        sinceLoaded = 0
    }

    fun loaded() {
        sinceLoaded = 0
    }

    fun next(url: String, cleartextPermitted: (String) -> Boolean): HttpLoad {
        val secure = secureVersion(url, cleartextPermitted)
        return when {
            secure == null -> HttpLoad.AsWritten
            tried.any { BrowserNavigationPolicy.sameAddress(it, secure) } -> HttpLoad.StopInsecure
            sinceLoaded >= MOST -> HttpLoad.StopMoving(secure)
            else -> HttpLoad.Securely(secure)
        }
    }

    fun started(load: HttpLoad.Securely) {
        tried.add(load.address)
        sinceLoaded += 1
    }

    companion object {
        const val MOST = 5
        private val NO_SECURE_SERVER = setOf(
            "net::ERR_CONNECTION_REFUSED", "net::ERR_CONNECTION_TIMED_OUT", "net::ERR_CONNECTION_RESET", "net::ERR_CONNECTION_CLOSED",
            "net::ERR_EMPTY_RESPONSE", "net::ERR_SSL_PROTOCOL_ERROR", "net::ERR_SSL_VERSION_OR_CIPHER_MISMATCH",
        )

        fun secureVersion(url: String, cleartextPermitted: (String) -> Boolean): String? =
            BrowserNavigationPolicy.httpHost(url)?.let { BrowserNavigationPolicy.httpsUpgrade(url, cleartextPermitted(it)) }

        fun insecureOnly(failed: String, error: String, upgraded: Pair<String, String>?): String? = when {
            BrowserNavigationPolicy.httpHost(failed) != null && error == "net::ERR_CLEARTEXT_NOT_PERMITTED" -> failed
            error in NO_SECURE_SERVER -> upgraded?.first?.takeIf {
                BrowserNavigationPolicy.httpsHost(failed).let { it != null && it == BrowserNavigationPolicy.httpsHost(upgraded.second) }
            }
            else -> null
        }
    }
}
