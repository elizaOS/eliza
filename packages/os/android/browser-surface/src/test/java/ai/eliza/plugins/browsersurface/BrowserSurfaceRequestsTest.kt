/** Verifies what a surface reports and delivers for file inputs, site permissions and zoom. */
package ai.eliza.plugins.browsersurface

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BrowserSurfaceRequestsTest {
    @Test
    fun acceptTypesKeepOnlyMimeTypes() {
        assertEquals(listOf("image/*", "application/pdf"),
            BrowserSurfaceRequests.acceptTypes(arrayOf(" Image/* ", ".pdf", "application/pdf", null, "", "image/*", "text/html;x")))
        assertEquals(emptyList<String>(), BrowserSurfaceRequests.acceptTypes(null))
    }

    @Test
    fun pickedFilesAreContentUrisWithinTheInputsLimit() {
        assertTrue(BrowserSurfaceRequests.pickedFiles(listOf("content"), multiple = false))
        assertTrue(BrowserSurfaceRequests.pickedFiles(List(BrowserSurfaceRequests.MAX_FILES) { "content" }, multiple = true))
        assertFalse(BrowserSurfaceRequests.pickedFiles(emptyList(), multiple = true))
        assertFalse(BrowserSurfaceRequests.pickedFiles(listOf("content", "content"), multiple = false))
        assertFalse(BrowserSurfaceRequests.pickedFiles(List(BrowserSurfaceRequests.MAX_FILES + 1) { "content" }, multiple = true))
        assertFalse(BrowserSurfaceRequests.pickedFiles(listOf("content", "file"), multiple = true))
        assertFalse(BrowserSurfaceRequests.pickedFiles(listOf(null), multiple = false))
    }

    @Test
    fun onlyCameraAndMicrophoneAreOffered() {
        val camera = BrowserSurfaceRequests.VIDEO_CAPTURE
        val microphone = BrowserSurfaceRequests.AUDIO_CAPTURE
        assertEquals(listOf("camera", "microphone"),
            BrowserSurfaceRequests.mediaKinds(arrayOf(camera, "android.webkit.resource.PROTECTED_MEDIA_ID", microphone, camera, null)))
        assertEquals(listOf(microphone), BrowserSurfaceRequests.mediaResources(setOf("microphone", "location")))
    }

    @Test
    fun aGrantNeedsTheHostAppsOwnAndroidPermission() {
        val fine = "android.permission.ACCESS_FINE_LOCATION"
        val coarse = "android.permission.ACCESS_COARSE_LOCATION"
        val camera = "android.permission.CAMERA"
        assertNull(BrowserSurfaceRequests.androidPermissionsToAsk("camera", { false }, { true }))
        assertEquals(listOf(camera), BrowserSurfaceRequests.androidPermissionsToAsk("camera", { true }, { false }))
        assertEquals(emptyList<String>(), BrowserSurfaceRequests.androidPermissionsToAsk("camera", { true }, { true }))
        assertEquals(listOf(fine, coarse), BrowserSurfaceRequests.androidPermissionsToAsk("location", { true }, { false }))
        assertEquals(emptyList<String>(), BrowserSurfaceRequests.androidPermissionsToAsk("location", { true }, { it == coarse }))
        assertEquals(listOf(coarse), BrowserSurfaceRequests.androidPermissionsToAsk("location", { it == coarse }, { false }))
        assertNull(BrowserSurfaceRequests.androidPermissionsToAsk("midi", { true }, { true }))
    }

    @Test
    fun aRefusedCertificateFailsThePageBeforeAnyOtherError() {
        val refused = BrowserSurfaceRequests.CERTIFICATE_REFUSED
        assertNull(BrowserSurfaceRequests.pageFailure(null, null))
        assertEquals(refused, BrowserSurfaceRequests.pageFailure(null, "https://a.test/"))
        assertEquals(refused, BrowserSurfaceRequests.pageFailure("net::ERR_FAILED", "https://a.test/"))
        assertEquals("net::ERR_FAILED", BrowserSurfaceRequests.pageFailure("net::ERR_FAILED", null))
    }

    @Test
    fun pageScaleIsDensityIndependentPixelsPerCssPixel() {
        assertEquals(1.0, BrowserSurfaceRequests.pageScale(2.625f, 2.625f), 0.0)
        assertEquals(0.4, BrowserSurfaceRequests.pageScale(1.05f, 2.625f), 0.0)
        assertEquals(2.5, BrowserSurfaceRequests.pageScale(6.5625f, 2.625f), 0.0)
        assertEquals(1.0, BrowserSurfaceRequests.pageScale(0f, 2.625f), 0.0)
    }

    // spec/os/browser/surface/pageRequests.md, "A window's page that needs another app or a refused sign-in is handed back to its opener"
    @Test
    fun aWaitingWindowLoadsOnlyWebPagesAndHandsTheRestToItsOpener() {
        val signIn = "https://accounts.google.com/o/oauth2/v2/auth?client_id=test"
        for ((held, live, target, load) in listOf(
            listOf(true, true, "https://a.test/", BrowserPageHandoffs.WindowLoad.LOAD),
            listOf(true, true, "about:blank", BrowserPageHandoffs.WindowLoad.LOAD),
            listOf(true, true, "tel:+15550100", BrowserPageHandoffs.WindowLoad.HAND_BACK),
            listOf(true, true, "javascript:alert(1)", BrowserPageHandoffs.WindowLoad.REFUSE),
            listOf(true, false, signIn, BrowserPageHandoffs.WindowLoad.HAND_BACK),
            listOf(false, true, signIn, BrowserPageHandoffs.WindowLoad.HAND_BACK),
            listOf(false, false, signIn, BrowserPageHandoffs.WindowLoad.LOAD),
            listOf(false, true, "tel:+15550100", BrowserPageHandoffs.WindowLoad.LOAD),
        )) assertEquals("$held $live $target", load, BrowserPageHandoffs.windowLoad(held as Boolean, live as Boolean, target as String))
    }

    // spec/os/browser/surface/pageRequests.md, "A file a waiting window gets is asked for on its opener, or on the window once it is claimed"
    @Test
    fun aWaitingWindowsFileIsAskedForOnAShownOpenerOrKeptForTheClaim() {
        for ((held, opener, started, file) in listOf(
            listOf(true, true, false, BrowserPageHandoffs.WindowFile.ASK_OPENER),
            listOf(true, false, false, BrowserPageHandoffs.WindowFile.ASK_ONCE_CLAIMED),
            listOf(true, true, true, BrowserPageHandoffs.WindowFile.ASK_ONCE_CLAIMED),
            listOf(false, true, false, BrowserPageHandoffs.WindowFile.ASK_HERE),
        )) assertEquals("$held $opener $started", file, BrowserPageHandoffs.windowFile(held as Boolean, opener as Boolean, started as Boolean))
    }

    @Test
    fun aSignInPageOpensInABrowserOtherThanThisApp() {
        val own = "com.example.consumer"
        assertEquals("com.android.chrome",
            BrowserSurfaceRequests.identityBrowser(own, "com.android.chrome", listOf(own, "org.mozilla.firefox", "com.android.chrome")))
        // This app as the default, or the system resolver, falls back to another browser.
        assertEquals("org.mozilla.firefox", BrowserSurfaceRequests.identityBrowser(own, own, listOf(own, "org.mozilla.firefox")))
        assertEquals("org.mozilla.firefox", BrowserSurfaceRequests.identityBrowser(own, "android", listOf("org.mozilla.firefox")))
        assertNull(BrowserSurfaceRequests.identityBrowser(own, own, listOf(own)))
        assertNull(BrowserSurfaceRequests.identityBrowser(own, null, emptyList()))
    }

    // spec/os/browser/surface/pageRequests.md, "The page I see or the one that failed opens in one named other browser only when I choose, and its closing is reported"
    @Test
    fun theOtherBrowserIsTheDefaultThenOneThatOpensBesideTheAppAndNeverAWebViewShell() {
        val own = "com.example.consumer"
        val shell = BrowserSurfaceRequests.WEBVIEW_SHELL
        val installed = listOf(own, shell, "org.mozilla.firefox", "com.android.chrome")
        fun browser(default: String?, browsers: List<String> = installed) =
            BrowserSurfaceRequests.identityBrowser(own, default, browsers, setOf(own, shell, "com.android.chrome"))
        assertEquals("org.mozilla.firefox", browser("org.mozilla.firefox"))
        assertEquals("com.android.chrome", browser("android"))
        assertEquals("com.android.chrome", browser(shell))
        assertEquals("org.mozilla.firefox", browser(null, listOf(shell, "org.mozilla.firefox")))
        assertNull(browser(shell, listOf(own, shell)))
    }

    @Test
    fun onlyAnUnblockedPageOutsideTheAppOpensInAnotherBrowser() {
        val app = "https://localhost/"
        fun openable(page: String?, insecure: String? = null, blocked: Boolean = false) =
            BrowserSurfaceRequests.openableAddress(page, insecure, blocked, app)
        assertEquals("https://shop.test/cart", openable("https://shop.test/cart"))
        assertEquals("http://old.test/", openable("https://other.test/", insecure = "http://old.test/"))
        for (page in listOf(null, "", "about:blank", "http://shop.test/", "https://localhost/home", "https://user:secret@shop.test/",
                "https://shop.test/" + "a".repeat(BrowserExternalPage.MAX_PAGE), "javascript:alert(1)")) assertNull(page, openable(page))
        assertNull(openable("https://shop.test/", blocked = true))
        assertNull(openable("https://shop.test/", insecure = "http://old.test/", blocked = true))
        assertNull(openable(null, insecure = "http://user:secret@old.test/"))
    }

    // spec/os/browser/surface/pageRequests.md, "Another app opens only for the held link I tapped, and for a refused sign-in page the website that asked opens in a full browser only when I choose"
    @Test
    fun onlyTheSignInPagesThatRefuseThisBrowserAreHandedOver() {
        for (google in listOf("https://accounts.google.com/", "https://ACCOUNTS.google.com:443/o/oauth2/v2/auth?state={a|b}"))
            assertEquals(google, "google", BrowserPageHandoffs.identityProvider(google))
        for (facebook in listOf("https://www.facebook.com/dialog/oauth?client_id=1", "https://m.facebook.com/v19.0/dialog/oauth?state={\"a\":1}|2",
                "https://facebook.com/V2.1/Dialog/OAuth/", "https://www.facebook.com/dialog/oauth"))
            assertEquals(facebook, "facebook", BrowserPageHandoffs.identityProvider(facebook))
        for (page in listOf("https://www.facebook.com/somepage", "https://www.facebook.com/", "https://www.facebook.com/login?next=/dialog/oauth",
                "https://www.facebook.com/#/dialog/oauth", "https://notfacebook.com/dialog/oauth", "https://facebook.com.evil.test/dialog/oauth",
                "https://accounts.google.com.evil.test/", "https://myaccounts.google.com/", "https://google.com/accounts", "https://evil.test/accounts.google.com",
                "http://accounts.google.com/", "http://www.facebook.com/dialog/oauth", "https://user@accounts.google.com/", "about:blank", null))
            assertNull(page, BrowserPageHandoffs.identityProvider(page))
    }

    // spec/os/browser/surface/lifecycle.md, "A page flagged unsafe is a security block with no way past it, and a site without a secure version stops as insecure-only"
    @Test
    fun aFlaggedPageAndAnInsecureSiteSayWhyTheyStopped() {
        fun failure(blocked: String? = null, flagged: Boolean = false, insecure: Boolean = false) =
            BrowserSurfaceRequests.pageFailure("net::ERR_FAILED", blocked, flagged, insecure)
        assertEquals(BrowserSurfaceRequests.FLAGGED_UNSAFE, failure("https://a.test/", flagged = true, insecure = true))
        assertEquals(BrowserSurfaceRequests.INSECURE_ONLY, failure(insecure = true))
        assertEquals("net::ERR_FAILED", failure())
    }

    private class Permission(val source: Any)

    @Test
    fun aWithdrawnPermissionLeavesUnansweredAndFreesItsPlace() {
        val holds = SurfaceHolds<String, Permission, String>()
        val camera = Any()
        val cameraId = holds.permissions.open(Permission(camera))
        val locationId = holds.permissions.open(Permission("location"))
        assertEquals(listOf(cameraId), holds.permissions.withdraw { it.source === camera }.keys.toList())
        assertEquals(1, holds.permissions.size())
        // The host's late answer to the withdrawn request finds nothing.
        assertNull(holds.permissions.take(cameraId))
        assertEquals("location", holds.permissions.take(locationId)?.source)
        assertNull(holds.permissions.take(locationId))
    }

    @Test
    fun closingEndsEverythingAndStaleRequestIdsFindNothing() {
        val holds = SurfaceHolds<String, Permission, String>()
        val (firstFile, none) = holds.holdFile("first input")
        assertNull(none)
        val (fileId, replaced) = holds.holdFile("second input")
        assertEquals("first input", replaced)
        assertNull(holds.file(firstFile))
        assertEquals("second input", holds.file(fileId))
        val permissionId = holds.permissions.open(Permission("camera"))
        val oldDownload = holds.holdDownload("old file")
        val downloadId = holds.holdDownload("report.pdf")
        assertNull(holds.takeDownload(oldDownload))

        val closed = holds.close()
        assertEquals("second input", closed.file)
        assertEquals(listOf(permissionId), closed.permissions.keys.toList())
        assertNull(holds.file(fileId))
        assertNull(holds.takeFile(fileId))
        assertNull(holds.permissions.get(permissionId))
        assertNull(holds.takeDownload(downloadId))
        val again = holds.close()
        assertNull(again.file)
        assertTrue(again.permissions.isEmpty())
    }

    @Test
    fun aSitePermissionAnswerSaysWhy() {
        fun outcome(held: Boolean = true, grant: Boolean = true, samePage: Boolean = true, missing: Boolean = false, androidAnswered: Boolean = false) =
            BrowserSurfaceRequests.sitePermissionOutcome(held, grant, samePage, missing, androidAnswered)
        assertEquals("granted", outcome())
        assertEquals("granted", outcome(androidAnswered = true))
        assertEquals("denied", outcome(grant = false, missing = true))
        assertEquals("ended", outcome(held = false, grant = false))
        assertEquals("ended", outcome(samePage = false))
        assertEquals("android-refused", outcome(missing = true, androidAnswered = true))
        // Android returned no answer (another request was showing) or no dialog could open.
        assertEquals("ended", outcome(missing = true))
        assertTrue(BrowserSurfaceRequests.capturesMedia(listOf("location", "microphone")))
        assertFalse(BrowserSurfaceRequests.capturesMedia(listOf("location")))
    }

    @Test
    fun aHeldDialogRefusesHistoryNavigationBeforeDispatch() {
        // A frozen page could take the traversal only after its dialog is answered, unawaited.
        assertEquals("DIALOG_OPEN", BrowserSurfaceRequests.historyRefusal(dialogHeld = true, current = true))
        assertEquals("DIALOG_OPEN", BrowserSurfaceRequests.historyRefusal(dialogHeld = true, current = false))
        assertEquals("STALE_REF", BrowserSurfaceRequests.historyRefusal(dialogHeld = false, current = false))
        assertNull(BrowserSurfaceRequests.historyRefusal(dialogHeld = false, current = true))
    }

    @Test
    fun anAnswerTakesItsRequestOnce() {
        val holds = SurfaceHolds<String, Permission, String>()
        val (fileId, _) = holds.holdFile("input")
        assertNull(holds.takeFile("someone-else"))
        assertEquals("input", holds.takeFile(fileId))
        assertNull(holds.takeFile(fileId))
        val downloadId = holds.holdDownload("report.pdf")
        assertNull(holds.takeDownload(null))
        assertEquals("report.pdf", holds.takeDownload(downloadId))
        assertNull(holds.takeDownload(downloadId))
    }
}
