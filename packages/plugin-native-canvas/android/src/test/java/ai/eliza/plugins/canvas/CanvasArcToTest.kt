package ai.eliza.plugins.canvas

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class CanvasArcToTest {
    private fun assertArc(
        arc: CanvasArcTo.TangentArc?,
        tangent1X: Float,
        tangent1Y: Float,
        left: Float,
        top: Float,
        startAngle: Float,
        sweep: Float,
        endX: Float,
        endY: Float,
    ) {
        assertNotNull(arc)
        arc!!
        assertEquals(tangent1X, arc.tangent1X, 0.001f)
        assertEquals(tangent1Y, arc.tangent1Y, 0.001f)
        assertEquals(left, arc.left, 0.001f)
        assertEquals(top, arc.top, 0.001f)
        assertEquals(startAngle, arc.startAngleDegrees, 0.001f)
        assertEquals(sweep, arc.sweepDegrees, 0.001f)
        assertEquals(endX, arc.endX, 0.001f)
        assertEquals(endY, arc.endY, 0.001f)
    }

    @Test
    fun rightAngleTurnArcsBetweenTheTangentPoints() {
        // (0,0) -> arcTo(100, 0, 100, 100, 20): line to (80,0), quarter arc
        // around centre (80,20) ending at (100,20), not a quarter arc
        // centred on the corner (100,0) overshooting to (120,0).
        assertArc(
            CanvasArcTo.compute(0f, 0f, 100f, 0f, 100f, 100f, 20f),
            tangent1X = 80f, tangent1Y = 0f,
            left = 60f, top = 0f,
            startAngle = -90f, sweep = 90f,
            endX = 100f, endY = 20f,
        )
    }

    @Test
    fun oppositeTurnSweepsTheOtherWayAroundItsCentre() {
        // (0,100) -> arcTo(0, 0, 100, 0, 20): line to (0,20), arc around
        // centre (20,20) from angle 180 to (20,0).
        assertArc(
            CanvasArcTo.compute(0f, 100f, 0f, 0f, 100f, 0f, 20f),
            tangent1X = 0f, tangent1Y = 20f,
            left = 0f, top = 0f,
            startAngle = 180f, sweep = 90f,
            endX = 20f, endY = 0f,
        )
    }

    @Test
    fun obtuseTurnSweepsOnlyTheAngleBetweenTheLines() {
        // (0,0) -> arcTo(100, 0, 200, 100, 30): the lines meet at 135
        // degrees, so the arc sweeps 45 degrees around centre
        // (100 - 30 / tan(67.5deg), 30).
        val arc = CanvasArcTo.compute(0f, 0f, 100f, 0f, 200f, 100f, 30f)
        assertNotNull(arc)
        arc!!
        assertEquals(87.574f, arc.tangent1X, 0.001f)
        assertEquals(0f, arc.tangent1Y, 0.001f)
        assertEquals(-90f, arc.startAngleDegrees, 0.001f)
        assertEquals(45f, arc.sweepDegrees, 0.001f)
        assertEquals(108.787f, arc.endX, 0.001f)
        assertEquals(8.787f, arc.endY, 0.001f)
    }

    @Test
    fun degenerateArcToHasNoArc() {
        // Zero or negative radius, coincident points, and collinear points
        // (straight on or turning back) all line to the corner instead.
        assertNull(CanvasArcTo.compute(0f, 0f, 100f, 0f, 100f, 100f, 0f))
        assertNull(CanvasArcTo.compute(0f, 0f, 100f, 0f, 100f, 100f, -20f))
        assertNull(CanvasArcTo.compute(100f, 0f, 100f, 0f, 100f, 100f, 20f))
        assertNull(CanvasArcTo.compute(0f, 0f, 100f, 0f, 100f, 0f, 20f))
        assertNull(CanvasArcTo.compute(0f, 0f, 100f, 0f, 200f, 0f, 20f))
        assertNull(CanvasArcTo.compute(0f, 0f, 100f, 0f, 0f, 0f, 20f))
        assertNull(CanvasArcTo.compute(0f, 0f, 100f, 0f, 100f, 100f, Float.NaN))
    }
}
