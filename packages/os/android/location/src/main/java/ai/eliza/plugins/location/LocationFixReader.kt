package ai.eliza.plugins.location

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class LocationFixReader(private val context: Context) {
    data class ProviderStatus(
        val gpsEnabled: Boolean,
        val networkEnabled: Boolean,
        val passiveEnabled: Boolean,
        val enabledProviders: List<String>,
    )

    data class Coordinates(
        val latitude: Double,
        val longitude: Double,
        val altitude: Double?,
        val accuracy: Double,
        val altitudeAccuracy: Double?,
        val speed: Double?,
        val heading: Double?,
        val timestamp: Long,
    )

    data class PositionResult(
        val coords: Coordinates,
        val cached: Boolean,
    )

    fun hasForegroundPermission(): Boolean =
        ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.ACCESS_FINE_LOCATION,
        ) == PackageManager.PERMISSION_GRANTED ||
            ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.ACCESS_COARSE_LOCATION,
            ) == PackageManager.PERMISSION_GRANTED

    /**
     * Tri-state foreground status matching the JS `LocationPermissionStatus`
     * contract (`granted | denied | prompt`). A never-requested permission must
     * report `prompt` (not `denied`) so the app shows the OS prompt instead of
     * deep-linking to settings. `checkSelfPermission` alone cannot tell
     * never-asked from denied, so — like the iOS `.notDetermined` mapping —
     * we use [ActivityCompat.shouldShowRequestPermissionRationale]: it is `true`
     * only after the user actively denied a prior request, so `rationale==true`
     * on an ungranted permission is `denied`, otherwise `prompt`. (Like
     * Capacitor's own default, an `Activity`-only read cannot tell a fresh
     * never-asked permission from a permanent "don't ask again" deny — both
     * yield `rationale==false` → `prompt`; Capacitor disambiguates the latter
     * with a "has-been-requested" preference. The contract that matters here —
     * a never-asked permission must report `prompt`, never `denied` — holds.)
     * Needs an [Activity] (the rationale check is Activity-scoped); the
     * production JS field still comes from Capacitor's
     * `getPermissionState("location")`.
     */
    fun readForegroundPermissionStatus(activity: Activity): String {
        if (hasForegroundPermission()) return "granted"

        val shouldShowRationale =
            ActivityCompat.shouldShowRequestPermissionRationale(
                activity,
                Manifest.permission.ACCESS_FINE_LOCATION,
            ) ||
                ActivityCompat.shouldShowRequestPermissionRationale(
                    activity,
                    Manifest.permission.ACCESS_COARSE_LOCATION,
                )

        return if (shouldShowRationale) "denied" else "prompt"
    }

    fun readProviderStatus(): ProviderStatus {
        val manager = context.getSystemService(Context.LOCATION_SERVICE) as LocationManager
        val enabledProviders = manager.getProviders(true).sorted()
        return ProviderStatus(
            gpsEnabled = LocationManager.GPS_PROVIDER in enabledProviders,
            networkEnabled = LocationManager.NETWORK_PROVIDER in enabledProviders,
            passiveEnabled = LocationManager.PASSIVE_PROVIDER in enabledProviders,
            enabledProviders = enabledProviders,
        )
    }

    fun buildPositionResult(location: Location, cached: Boolean): PositionResult =
        PositionResult(
            coords = Coordinates(
                latitude = location.latitude,
                longitude = location.longitude,
                altitude = if (location.hasAltitude()) location.altitude else null,
                accuracy = location.accuracy.toDouble(),
                altitudeAccuracy = if (
                    Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
                    location.hasVerticalAccuracy()
                ) {
                    location.verticalAccuracyMeters.toDouble()
                } else {
                    null
                },
                speed = if (location.hasSpeed()) location.speed.toDouble() else null,
                heading = if (location.hasBearing()) location.bearing.toDouble() else null,
                timestamp = location.time,
            ),
            cached = cached,
        )

    private val manager: LocationManager
        get() = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
            ?: throw IllegalStateException("Location service is unavailable")

    private val handler = Handler(Looper.getMainLooper())

    private companion object {
        val providers = Executors.newFixedThreadPool(2)
        val removal = Executors.newSingleThreadExecutor()
    }

    class RequestHandle internal constructor(private var cancelRequest: (() -> Unit)?) {
        fun cancel() {
            check(Looper.myLooper() == Looper.getMainLooper())
            val cancel = cancelRequest ?: return
            cancelRequest = null
            cancel()
        }
    }

    private sealed class Mode(val intervalMs: Long, val distanceMeters: Float) {
        class Once(val timeoutMs: Long) : Mode(0, 0f)
        class Watch(intervalMs: Long, distanceMeters: Float) : Mode(intervalMs, distanceMeters)
    }

    private class Callbacks(
        val registered: () -> Unit,
        val fix: (Location, Boolean) -> Unit,
        val error: (String, String) -> Unit,
    )

    private fun selectProvider(service: LocationManager, accuracy: String): String {
        val fine = ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED
        if (!fine && !hasForegroundPermission()) throw SecurityException("Location permission required")
        val candidates = when {
            accuracy == "passive" -> listOf(LocationManager.PASSIVE_PROVIDER)
            !fine -> listOf(LocationManager.NETWORK_PROVIDER, "fused")
            accuracy == "best" || accuracy == "high" ->
                listOf(LocationManager.GPS_PROVIDER, "fused", LocationManager.NETWORK_PROVIDER)
            else -> listOf(LocationManager.NETWORK_PROVIDER, "fused", LocationManager.GPS_PROVIDER)
        }
        val enabled = service.getProviders(true)
        return candidates.firstOrNull { it in enabled }
            ?: throw IllegalStateException("No enabled location provider supports the requested accuracy and permission")
    }

    private inner class Request(
        private val mode: Mode,
        private val accuracy: String,
        private val maxAgeMs: Long,
        callbacks: Callbacks,
    ) : LocationListener {
        @Volatile private var active: Callbacks? = callbacks
        private var registration: LocationManager? = null
        private var ready = false
        private var deliveredLive = false
        private val timeout = Runnable { fail("TIMEOUT", "Location request timed out") }

        fun start(): RequestHandle {
            check(Looper.myLooper() == handler.looper)
            require(accuracy in setOf("best", "high", "medium", "low", "passive")) {
                "accuracy must be best, high, medium, low, or passive"
            }
            require(maxAgeMs >= 0) { "maxAge must be non-negative" }
            if (mode is Mode.Once) handler.postDelayed(timeout, mode.timeoutMs)
            lookUp(maxAgeMs > 0)
            return RequestHandle(::retire)
        }

        private fun fresh(location: Location): Boolean {
            val age = SystemClock.elapsedRealtimeNanos() - location.elapsedRealtimeNanos
            return age in 0..TimeUnit.MILLISECONDS.toNanos(maxAgeMs)
        }

        private fun lookUp(allowCache: Boolean) {
            providers.execute {
                if (active == null) return@execute
                try {
                    val service = manager
                    if (active == null) return@execute
                    val provider = selectProvider(service, accuracy)
                    if (active == null) return@execute
                    if (allowCache && mode is Mode.Once) {
                        val cached = service.getLastKnownLocation(provider)
                        if (cached != null && fresh(cached)) {
                            handler.post {
                                if (active != null) {
                                    if (fresh(cached)) deliver(cached, true) else lookUp(false)
                                }
                            }
                            return@execute
                        }
                    }
                    if (active == null) return@execute
                    service.requestLocationUpdates(provider, mode.intervalMs, mode.distanceMeters, this, handler.looper)
                    handler.post {
                        if (active == null) remove(service)
                        else {
                            registration = service
                            registered()
                        }
                    }
                    if (mode is Mode.Watch && allowCache && active != null) {
                        val cached = service.getLastKnownLocation(provider) ?: return@execute
                        handler.post { if (!deliveredLive && fresh(cached)) deliver(cached, true) }
                    }
                } catch (denied: SecurityException) {
                    handler.post { fail("PERMISSION_DENIED", "Location permission required") }
                } catch (unavailable: RuntimeException) {
                    handler.post {
                        if (registration == null) fail("POSITION_UNAVAILABLE", "Location provider unavailable")
                    }
                }
            }
        }

        private fun registered() {
            if (ready) return
            ready = true
            active?.registered?.invoke()
        }

        private fun deliver(location: Location, cached: Boolean) {
            val callbacks = active ?: return
            if (mode is Mode.Once) retire()
            callbacks.fix(location, cached)
        }

        private fun fail(code: String, message: String) {
            val callbacks = active ?: return
            retire()
            callbacks.error(code, message)
        }

        private fun remove(service: LocationManager) {
            removal.execute {
                try {
                    service.removeUpdates(this)
                } catch (unavailable: RuntimeException) {
                    return@execute
                }
            }
        }

        private fun retire() {
            active = null
            handler.removeCallbacks(timeout)
            registration?.let(::remove)
            registration = null
        }

        override fun onLocationChanged(location: Location) {
            registered()
            deliveredLive = true
            deliver(location, false)
        }

        override fun onProviderDisabled(provider: String) {
            val message = "Location provider $provider was disabled"
            if (mode is Mode.Once) fail("POSITION_UNAVAILABLE", message)
            else {
                registered()
                active?.error?.invoke("POSITION_UNAVAILABLE", message)
            }
        }

        override fun onProviderEnabled(provider: String) = Unit

        @Deprecated("Required on older Android releases")
        override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) = Unit
    }

    fun watchPosition(
        accuracy: String,
        intervalMs: Long,
        distanceMeters: Float,
        onLocation: (Location) -> Unit,
        onUnavailable: (String) -> Unit,
    ): RequestHandle = watchPosition(accuracy, intervalMs, distanceMeters, 0, {},
        { location, _ -> onLocation(location) }, { _, message -> onUnavailable(message) })

    internal fun watchPosition(
        accuracy: String,
        intervalMs: Long,
        distanceMeters: Float,
        maxAgeMs: Long,
        onRegistered: () -> Unit,
        onLocation: (Location, Boolean) -> Unit,
        onError: (String, String) -> Unit,
    ): RequestHandle {
        require(intervalMs >= 0) { "minInterval must be non-negative" }
        require(distanceMeters.isFinite() && distanceMeters >= 0) { "minDistance must be non-negative and finite" }
        return Request(Mode.Watch(intervalMs, distanceMeters), accuracy, maxAgeMs,
            Callbacks(onRegistered, onLocation, onError)).start()
    }

    @JvmOverloads
    fun getCurrentPosition(
        accuracy: String,
        timeoutMs: Long,
        maxAgeMs: Long,
        onLocation: (Location, Boolean) -> Unit,
        onError: (String, String) -> Unit,
        onRegistered: () -> Unit = {},
    ): RequestHandle {
        require(timeoutMs > 0) { "timeout must be positive" }
        return Request(Mode.Once(timeoutMs), accuracy, maxAgeMs,
            Callbacks(onRegistered, onLocation, onError)).start()
    }
}
