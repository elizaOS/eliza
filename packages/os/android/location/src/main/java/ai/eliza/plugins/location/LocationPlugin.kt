package ai.eliza.plugins.location

import android.Manifest
import android.location.Location
import android.os.Handler
import android.os.Looper
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import java.util.UUID
import java.util.concurrent.Executors

@CapacitorPlugin(
    name = "ElizaLocation",
    permissions = [Permission(alias = "location", strings = [
        Manifest.permission.ACCESS_FINE_LOCATION,
        Manifest.permission.ACCESS_COARSE_LOCATION,
    ])],
)
class LocationPlugin : Plugin() {
    private enum class Action { CHECK, REQUEST, CURRENT, WATCH }
    private class Pending(val call: PluginCall, val action: Action)

    private val reader by lazy { LocationFixReader(context.applicationContext) }
    private val mainHandler = Handler(Looper.getMainLooper())
    private val permissions = Executors.newSingleThreadExecutor()
    private val watches = mutableMapOf<String, LocationFixReader.RequestHandle>()
    private val requests = mutableMapOf<String, Pair<PluginCall, LocationFixReader.RequestHandle>>()
    private val pendingActions = mutableMapOf<String, Pending>()
    private var destroyed = false

    @PluginMethod
    fun getCurrentPosition(call: PluginCall) = checkAccess(call, Action.CURRENT)

    private fun getCurrentPositionInternal(call: PluginCall) {
        val timeout = duration(call, "timeout", 10000.0, positive = true)
        val maxAge = duration(call, "maxAge", 0.0)
        val key = call.callbackId
        val request = reader.getCurrentPosition(call.getString("accuracy") ?: "high", timeout, maxAge,
            { location, cached ->
                requests.remove(key)?.first?.resolve(buildLocationResult(location, cached))
            },
            { code, message ->
                requests.remove(key)?.first?.let { rejectLocation(it, code, message) }
            },
        )
        requests[key] = call to request
    }

    @PluginMethod
    fun watchPosition(call: PluginCall) = checkAccess(call, Action.WATCH)

    private fun watchPositionInternal(call: PluginCall) {
        val interval = duration(call, "minInterval", 0.0)
        val distance = number(call, "minDistance", 0.0)
        require(distance.isFinite() && distance >= 0 && distance <= Float.MAX_VALUE) {
            "minDistance must be non-negative and finite"
        }
        val accuracy = call.getString("accuracy") ?: "high"
        val maxAge = duration(call, "maxAge", 0.0)
        val watchId = UUID.randomUUID().toString()
        val key = call.callbackId
        val request = reader.watchPosition(accuracy, interval, distance.toFloat(), maxAge,
            onRegistered = {
                requests.remove(key)?.let { (pending, handle) ->
                    watches[watchId] = handle
                    pending.resolve(JSObject().apply { put("watchId", watchId) })
                }
            },
            onLocation = { location, cached ->
                notifyListeners("locationChange", buildLocationResult(location, cached))
            },
            onError = { code, message ->
                val pending = requests.remove(key)
                if (pending == null) notifyListeners("error", buildErrorEvent(code, message))
                else rejectLocation(pending.first, code, message)
            },
        )
        requests[key] = call to request
    }

    @PluginMethod
    fun clearWatch(call: PluginCall) = runLocationCall(call) {
        val watchId = call.getString("watchId")
        require(!watchId.isNullOrBlank()) { "Missing watchId" }
        watches.remove(watchId)?.cancel()
        call.resolve()
    }

    private fun number(call: PluginCall, name: String, default: Double): Double {
        if (!call.data.has(name)) return default
        val value = call.data.opt(name)
        require(value is Number) { "$name must be a number" }
        return value.toDouble()
    }

    private fun duration(call: PluginCall, name: String, default: Double, positive: Boolean = false): Long {
        val value = number(call, name, default)
        require(value.isFinite() && value >= (if (positive) 1.0 else 0.0) && value < Long.MAX_VALUE.toDouble()) {
            "$name must be ${if (positive) "positive" else "non-negative"} finite milliseconds"
        }
        return value.toLong()
    }

    private fun runLocationCall(call: PluginCall, expected: Pending? = null, operation: () -> Unit) {
        mainHandler.post {
            if (expected != null && !pendingActions.remove(call.callbackId, expected)) return@post
            if (destroyed) {
                call.reject("Location plugin was destroyed", "CANCELLED")
                return@post
            }
            try {
                operation()
            } catch (error: SecurityException) {
                // error-policy:J1 Permission may be revoked between admission and framework access.
                rejectLocation(call, "PERMISSION_DENIED", "Location permission required")
            } catch (error: IllegalArgumentException) {
                // error-policy:J3 Malformed options reject without fabricating a location.
                call.reject(error.message, "INVALID_ARGUMENT", error)
            } catch (error: IllegalStateException) {
                // error-policy:J1 Missing or disabled framework providers become an explicit bridge error.
                rejectLocation(call, "POSITION_UNAVAILABLE", error.message ?: "Location service unavailable")
            }
        }
    }

    private fun rejectLocation(call: PluginCall, code: String, message: String) {
        notifyListeners("error", buildErrorEvent(code, message))
        call.reject(message, code)
    }

    @PluginMethod
    override fun checkPermissions(call: PluginCall) = checkAccess(call, Action.CHECK)

    @PluginMethod
    override fun requestPermissions(call: PluginCall) = checkAccess(call, Action.REQUEST)

    @PermissionCallback
    private fun handlePermissionResult(call: PluginCall?) {
        val pending = pendingActions.remove(call?.callbackId ?: return) ?: return
        checkAccess(pending.call, pending.action, prompted = true)
    }

    private fun checkAccess(call: PluginCall, action: Action, prompted: Boolean = false) = runLocationCall(call) {
        val key = call.callbackId
        val pending = Pending(call, action)
        pendingActions[key] = pending
        permissions.execute {
            val access = try {
                readAccess()
            } catch (unavailable: RuntimeException) {
                null
            }
            runLocationCall(call, pending) answered@{
                if (access == null) {
                    rejectLocation(call, "POSITION_UNAVAILABLE", "Location permission unavailable")
                    return@answered
                }
                val granted = access == Access.PRECISE || access == Access.APPROXIMATE
                if (action != Action.CHECK && !granted && !prompted) {
                    requestPermissionForAlias("location", call, "handlePermissionResult")
                    pendingActions[key] = pending
                } else if (action == Action.CHECK || action == Action.REQUEST) {
                    if (prompted && !granted) notifyListeners("error", buildErrorEvent("PERMISSION_DENIED", "Location permission denied"))
                    call.resolve(JSObject().apply {
                        put("location", access.status)
                        put("accuracy", access.accuracy)
                    })
                } else if (!granted) {
                    rejectLocation(call, "PERMISSION_DENIED", "Location permission denied")
                } else if (action == Action.CURRENT) getCurrentPositionInternal(call)
                else watchPositionInternal(call)
            }
        }
    }

    override fun hasRequiredPermissions(): Boolean = reader.hasForegroundPermission()

    private enum class Access(val status: String, val accuracy: String) {
        PRECISE("granted", "precise"),
        APPROXIMATE("granted", "approximate"),
        PROMPT("prompt", "none"),
        DENIED("denied", "none"),
    }

    private fun readAccess(): Access = when {
        androidx.core.content.ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) ==
            android.content.pm.PackageManager.PERMISSION_GRANTED -> Access.PRECISE
        reader.hasForegroundPermission() -> Access.APPROXIMATE
        getPermissionState("location") == com.getcapacitor.PermissionState.DENIED -> Access.DENIED
        else -> Access.PROMPT
    }

    private fun buildLocationResult(location: Location, cached: Boolean): JSObject {
        val position = reader.buildPositionResult(location, cached)
        val coordsData = position.coords
        val coords = JSObject().apply {
            put("latitude", coordsData.latitude)
            put("longitude", coordsData.longitude)
            coordsData.altitude?.let {
                put("altitude", it)
            }
            put("accuracy", coordsData.accuracy)
            coordsData.altitudeAccuracy?.let {
                put("altitudeAccuracy", it)
            }
            coordsData.speed?.let {
                put("speed", it)
            }
            coordsData.heading?.let {
                put("heading", it)
            }
            put("timestamp", coordsData.timestamp)
        }

        return JSObject().apply {
            put("coords", coords)
            put("cached", position.cached)
        }
    }

    private fun buildErrorEvent(code: String, message: String): JSObject {
        return JSObject().apply {
            put("code", code)
            put("message", message)
        }
    }

    override fun handleOnDestroy() {
        destroyed = true
        for ((call, request) in requests.values) {
            request.cancel()
            call.reject("Location request cancelled because the plugin was destroyed", "CANCELLED")
        }
        requests.clear()
        for (request in watches.values) request.cancel()
        watches.clear()
        pendingActions.values.forEach { it.call.reject("Location plugin was destroyed", "CANCELLED") }
        pendingActions.clear()
        permissions.shutdownNow()
        super.handleOnDestroy()
    }
}
