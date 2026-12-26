// spec/os/browser/surface/lifecycle.md, "A page flagged unsafe is a security block with no way past it, and a site without a secure version stops as insecure-only"; spec/os/browser/surface/pageRequests.md, "Another app opens only for the held link I tapped, and for a refused sign-in page the website that asked opens in a full browser only when I choose"
package ai.eliza.plugins.browsersurface

import android.content.Context
import androidx.webkit.ProxyConfig
import androidx.webkit.ProxyController
import java.io.Closeable
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.KeyStore
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import org.junit.Assert.assertTrue

internal class SecureSites(private val context: Context) : Closeable {
    val requests = CopyOnWriteArrayList<String>()

    @Volatile
    var mended = false

    private val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
    private val site = tls("site")
    private val stranger = tls("stranger")

    init {
        Thread {
            while (!server.isClosed) {
                val socket = try { server.accept() } catch (_: Exception) { break }
                Thread { runCatching { socket.use(::tunnel) } }.apply { isDaemon = true }.start()
            }
        }.apply { isDaemon = true }.start()
        val rule = ProxyConfig.Builder().addProxyRule("127.0.0.1:${server.localPort}").build()
        settled { ProxyController.getInstance().setProxyOverride(rule, Runnable::run, it) }
    }

    override fun close() {
        settled { ProxyController.getInstance().clearProxyOverride(Runnable::run, it) }
        server.close()
    }

    private fun settled(change: (Runnable) -> Unit) {
        val done = CountDownLatch(1)
        change(Runnable(done::countDown))
        assertTrue("the proxy did not change", done.await(20, TimeUnit.SECONDS))
    }

    private fun tls(alias: String): SSLContext {
        val password = "fixture".toCharArray()
        val all = KeyStore.getInstance("PKCS12")
        context.resources.openRawResource(ai.eliza.plugins.browsersurface.test.R.raw.native_browser_fixture_site).use { all.load(it, password) }
        val one = KeyStore.getInstance("PKCS12").apply {
            load(null, null)
            setKeyEntry(alias, all.getKey(alias, password), password, all.getCertificateChain(alias))
        }
        val keys = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply { init(one, password) }
        return SSLContext.getInstance("TLS").apply { init(keys.keyManagers, null, null) }
    }

    private fun head(socket: Socket): List<String> {
        val input = socket.getInputStream().bufferedReader()
        return generateSequence { input.readLine()?.takeIf(String::isNotEmpty) }.toList()
    }

    private fun tunnel(socket: Socket) {
        val (method, target) = head(socket).firstOrNull()?.split(" ") ?: return
        val host = target.substringBeforeLast(':')
        if (method != "CONNECT") {
            requests += "$method $target"
            return
        }
        socket.getOutputStream().write("HTTP/1.1 200 OK\r\n\r\n".toByteArray())
        when (host.substringBefore('.')) {
            "closed" -> return
            "reset" -> {
                socket.getInputStream().read()
                socket.setSoLinger(true, 0)
                return
            }
        }
        val context = if (host.startsWith("mend.") && !mended) stranger else site
        val secure = context.socketFactory.createSocket(socket, host, 443, true) as SSLSocket
        secure.useClientMode = false
        secure.use { answer(host, it) }
    }

    private fun answer(host: String, socket: Socket) {
        val path = head(socket).firstOrNull()?.split(" ")?.getOrNull(1) ?: return
        requests += host + path
        val left = path.substringAfterLast('/').toIntOrNull() ?: 0
        val (status, body) = if (left > 0 && path.startsWith("/hop/")) "302 Found\r\nLocation: http://$host/hop/${left - 1}" to ""
        else if (path.startsWith("/away/")) "302 Found\r\nLocation: " + (if (left > 1) "http://$host/away/${left - 1}" else "http://store.site.test/page") to ""
        else when (path) {
            "/empty" -> return
            "/nothing" -> "204 No Content" to ""
            "/leave" -> "302 Found\r\nLocation: $SIGN_IN" to ""
            "/insecure" -> "302 Found\r\nLocation: http://$host/insecure" to ""
            "/login" -> "200 OK" to LOGIN
            "/moving-login" -> "200 OK" to "$LOGIN<script>history.replaceState(null,'','/moved-login')</script>"
            "/windows" -> "200 OK" to WINDOWS
            "/window" -> "200 OK" to WINDOW
            "/files" -> "200 OK" to FILES
            "/statement" -> "200 OK\r\nContent-Disposition: attachment; filename=\"statement.pdf\"" to "%PDF-1.4"
            "/ready" -> "200 OK" to "<!doctype html><title>Ready</title><script>onload=()=>setTimeout(()=>{location.href='/statement'},100)</script>"
            "/start" -> "302 Found\r\nLocation: https://$host/window" to ""
            "/again" -> "200 OK" to "<!doctype html><script>onload=()=>setTimeout(()=>location.href='http://$host/again',200)</script>"
            else -> "200 OK" to "<!doctype html><meta name=viewport content=\"width=device-width\"><title>$host$path</title>" +
                "<a href=\"$SIGN_IN\" style=\"position:fixed;inset:0\">sign in</a>"
        }
        socket.getOutputStream().write(("HTTP/1.1 $status\r\nContent-Type: ${if (body.startsWith("%PDF")) "application/pdf" else "text/html"}\r\nContent-Length: ${body.length}\r\n" +
            "Connection: close\r\n\r\n$body").toByteArray())
    }

    companion object {
        private const val LOGIN = "<!doctype html><meta name=viewport content=\"width=device-width\"><title>Log in</title>" +
            "<script>var submitted=0;function copy(){document.title=document.querySelector('p').textContent=[...document.forms[0].elements].map(e=>e.value).join(' ')}</script>" +
            "<style>input{position:fixed;left:0;width:100%;height:30%}</style><p>Log in</p>" +
            "<form onsubmit=\"submitted++;return false\" oninput=\"copy()\"><input name=username autocomplete=username style=\"top:0\">" +
            "<input name=password type=password autocomplete=current-password style=\"top:30%\">" +
            "<input name=code autocomplete=one-time-code style=\"top:60%\"></form>"
        private const val WINDOWS = "<!doctype html><meta name=viewport content=\"width=device-width\"><title>Windows</title>" +
            "<style>a,button{position:fixed;left:0;width:100%;height:25%}</style><script>onmessage=e=>{document.title=e.data}</script>" +
            "<button style=\"top:0\" onclick=\"window.open('https://login.site.test/window')\">sign in</button>" +
            "<a style=\"top:25%\" target=_blank rel=noopener href=\"https://login.site.test/window\">apart</a>" +
            "<button style=\"top:50%\" onclick=\"blank=window.open()\">blank</button>" +
            "<button style=\"top:75%\" onclick=\"window.open('https://accounts.google.com/o/oauth2/v2/auth?client_id=test')\">provider</button>"
        private const val FILES = "<!doctype html><meta name=viewport content=\"width=device-width\"><title>Files</title>" +
            "<style>a,button{position:fixed;left:0;width:100%;height:33%}</style>" +
            "<a style=\"top:0\" target=_blank href=\"/statement\">statement</a>" +
            "<a style=\"top:33%\" target=_blank href=\"/ready\">ready</a>" +
            "<button style=\"top:66%\" onclick=\"window.open(window.next||'/start')\">start</button>"
        private const val WINDOW = "<!doctype html><meta name=viewport content=\"width=device-width\"><title>Window</title>" +
            "<script>var early=confirm('early')+' '+window.open('/early');function finish(){opener.postMessage('signed in','*');close()}</script>" +
            "<button onclick=\"finish()\">Finish</button>"
        const val SIGN_IN = "https://accounts.google.com/o/oauth2/v2/auth?client_id=test"
    }
}
