package ai.eliza.plugins.appblocker

/**
 * Pure foreground-block decision for [AppBlockerForegroundService].
 *
 * Only this app and the actual current home package are exempt. Matching
 * the substring "launcher" (the previous rule) silently exempted every
 * user-selected app whose package name merely contains that word, e.g.
 * `com.example.launcherblocker`, even though it is listed, saved, and
 * reported as blocked.
 */
object AppBlockerDecision {
    fun shouldBlock(
        foregroundPackage: String,
        ownPackageName: String,
        homePackageName: String?,
        blockedPackageNames: Set<String>,
    ): Boolean =
        foregroundPackage != ownPackageName &&
            foregroundPackage != "com.android.launcher" &&
            foregroundPackage != homePackageName &&
            blockedPackageNames.contains(foregroundPackage)
}
