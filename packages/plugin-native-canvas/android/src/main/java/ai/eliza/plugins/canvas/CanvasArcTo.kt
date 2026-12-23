package ai.eliza.plugins.canvas

import kotlin.math.acos
import kotlin.math.atan2
import kotlin.math.hypot
import kotlin.math.sin
import kotlin.math.tan

/**
 * Pure tangent-arc geometry for the canvas `arcTo(x1, y1, x2, y2, radius)`
 * path command, matching the iOS bridge's `CGPath.addArc(tangent1End:
 * tangent2End:radius:)`: the arc of the given radius is tangent to the line
 * from the current point to (x1, y1) and to the line from (x1, y1) to
 * (x2, y2). Extracted from [CanvasPath] so it can be unit-tested on the JVM
 * without a live canvas surface.
 */
object CanvasArcTo {
    data class TangentArc(
        /** Point where the line from the current point meets the arc. */
        val tangent1X: Float,
        val tangent1Y: Float,
        /** Bounding oval of the arc's circle, for `Path.arcTo`. */
        val left: Float,
        val top: Float,
        val right: Float,
        val bottom: Float,
        val startAngleDegrees: Float,
        val sweepDegrees: Float,
        /** Point where the arc ends (the second tangent point). */
        val endX: Float,
        val endY: Float,
    )

    /**
     * Returns the tangent arc, or null when no arc exists and the caller
     * should simply line to (x1, y1): a non-positive or non-finite radius,
     * the current point or (x2, y2) coinciding with (x1, y1), or the three
     * points being collinear (a straight line or a turn back on itself).
     */
    fun compute(
        currentX: Float,
        currentY: Float,
        x1: Float,
        y1: Float,
        x2: Float,
        y2: Float,
        radius: Float,
    ): TangentArc? {
        val values = listOf(currentX, currentY, x1, y1, x2, y2, radius)
        if (radius <= 0f || values.any { !it.isFinite() }) return null

        val v1x = (currentX - x1).toDouble()
        val v1y = (currentY - y1).toDouble()
        val v2x = (x2 - x1).toDouble()
        val v2y = (y2 - y1).toDouble()
        val length1 = hypot(v1x, v1y)
        val length2 = hypot(v2x, v2y)
        if (length1 == 0.0 || length2 == 0.0) return null
        val u1x = v1x / length1
        val u1y = v1y / length1
        val u2x = v2x / length2
        val u2y = v2y / length2

        val dot = (u1x * u2x + u1y * u2y).coerceIn(-1.0, 1.0)
        val theta = acos(dot)
        if (theta < 1e-6 || theta > Math.PI - 1e-6) return null

        val r = radius.toDouble()
        // Distance from (x1, y1) to each tangent point along its line, and
        // from (x1, y1) to the circle centre along the angle bisector.
        val tangentDistance = r / tan(theta / 2)
        val tangent1X = x1 + u1x * tangentDistance
        val tangent1Y = y1 + u1y * tangentDistance
        val tangent2X = x1 + u2x * tangentDistance
        val tangent2Y = y1 + u2y * tangentDistance
        val bisectorX = u1x + u2x
        val bisectorY = u1y + u2y
        val bisectorLength = hypot(bisectorX, bisectorY)
        val centreDistance = r / sin(theta / 2)
        val centreX = x1 + bisectorX / bisectorLength * centreDistance
        val centreY = y1 + bisectorY / bisectorLength * centreDistance

        val startX = tangent1X - centreX
        val startY = tangent1Y - centreY
        val endVectorX = tangent2X - centreX
        val endVectorY = tangent2Y - centreY
        val startAngle = Math.toDegrees(atan2(startY, startX))
        val sweep = Math.toDegrees(
            atan2(
                startX * endVectorY - startY * endVectorX,
                startX * endVectorX + startY * endVectorY,
            )
        )

        return TangentArc(
            tangent1X = tangent1X.toFloat(),
            tangent1Y = tangent1Y.toFloat(),
            left = (centreX - r).toFloat(),
            top = (centreY - r).toFloat(),
            right = (centreX + r).toFloat(),
            bottom = (centreY + r).toFloat(),
            startAngleDegrees = startAngle.toFloat(),
            sweepDegrees = sweep.toFloat(),
            endX = tangent2X.toFloat(),
            endY = tangent2Y.toFloat(),
        )
    }
}
