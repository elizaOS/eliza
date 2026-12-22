package ai.eliza.plugins.canvas

import org.junit.Assert.assertArrayEquals
import org.junit.Test

class CanvasGradientStopsTest {
    @Test
    fun emptyStopsBecomeTwoFallbackStops() {
        val (colors, positions) = CanvasGradientStops.normalize(emptyList(), emptyList(), 0xFF000000.toInt())
        assertArrayEquals(intArrayOf(0xFF000000.toInt(), 0xFF000000.toInt()), colors)
        assertArrayEquals(floatArrayOf(0f, 1f), positions, 0f)
    }

    @Test
    fun singleStopIsDuplicatedAcrossTheFullRange() {
        val red = 0xFFFF0000.toInt()
        val (colors, positions) = CanvasGradientStops.normalize(listOf(red), listOf(0f), 0xFF000000.toInt())
        assertArrayEquals(intArrayOf(red, red), colors)
        assertArrayEquals(floatArrayOf(0f, 1f), positions, 0f)
    }

    @Test
    fun multipleStopsPassThroughUnchanged() {
        val (colors, positions) = CanvasGradientStops.normalize(
            listOf(0xFFFF0000.toInt(), 0xFF0000FF.toInt()),
            listOf(0.25f, 0.75f),
            0xFF000000.toInt()
        )
        assertArrayEquals(intArrayOf(0xFFFF0000.toInt(), 0xFF0000FF.toInt()), colors)
        assertArrayEquals(floatArrayOf(0.25f, 0.75f), positions, 0f)
    }
}
