package ai.eliza.plugins.canvas

/**
 * Pure normalization of canvas gradient stops for Android shader
 * constructors, which require at least two colors. Extracted from
 * [CanvasPlugin] (like [CanvasPath]) so it can be unit-tested on the JVM
 * without a live canvas surface.
 */
object CanvasGradientStops {
    /**
     * Returns color/position arrays safe to pass to `LinearGradient` or
     * `RadialGradient`: empty stops become two [fallbackColor] stops, and
     * a single stop is duplicated across the full range so it renders as
     * the solid color it names. Two or more stops pass through unchanged.
     */
    fun normalize(
        colors: List<Int>,
        positions: List<Float>,
        fallbackColor: Int
    ): Pair<IntArray, FloatArray> {
        return when {
            colors.isEmpty() ->
                intArrayOf(fallbackColor, fallbackColor) to floatArrayOf(0f, 1f)
            colors.size == 1 ->
                intArrayOf(colors[0], colors[0]) to floatArrayOf(0f, 1f)
            else ->
                colors.toIntArray() to positions.toFloatArray()
        }
    }
}
