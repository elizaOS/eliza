import { describe, expect, test } from "vitest"
import {
  IMMERSIVE_WALLPAPER_SURFACE,
  resolveSurfaceManifest,
  SURFACE_CAPABILITIES,
  SURFACE_ISOLATION_LEVELS,
  surfaceGrants,
} from "../src/views/surface-manifest.vibe"
import type {
  ResolvedSurfaceManifest,
  SurfaceCapability,
  SurfaceManifestBearer,
} from "../src/types/surface-manifest.vibe"

describe("surface-manifest hardening", () => {
  test("exported constants and IMMERSIVE_WALLPAPER_SURFACE are deeply frozen against tampering", () => {
    expect(Object.isFrozen(SURFACE_ISOLATION_LEVELS)).toBe(true)
    expect(Object.isFrozen(SURFACE_CAPABILITIES)).toBe(true)
    expect(Object.isFrozen(IMMERSIVE_WALLPAPER_SURFACE)).toBe(true)
    expect(Object.isFrozen(IMMERSIVE_WALLPAPER_SURFACE.layout)).toBe(true)
    expect(Object.isFrozen(IMMERSIVE_WALLPAPER_SURFACE.capabilities)).toBe(true)
    expect(() => {
      ;(IMMERSIVE_WALLPAPER_SURFACE.capabilities as SurfaceCapability[]).push("storage")
    }).toThrow(TypeError)
  })

  test("resolveSurfaceManifest returns an immutable ReadonlySet view, drops unknown/non-string capabilities, and handles non-iterable capabilities", () => {
    const resolved = resolveSurfaceManifest({
      surface: {
        background: "shared",
        capabilities: [
          "wallpaper",
          "forged:admin" as SurfaceCapability,
          123 as unknown as SurfaceCapability,
        ],
      },
    })
    expect(Object.isFrozen(resolved)).toBe(true)
    expect(Object.isFrozen(resolved.layout)).toBe(true)
    expect(Object.isFrozen(resolved.capabilities)).toBe(true)
    expect("add" in resolved.capabilities).toBe(false)
    expect("delete" in resolved.capabilities).toBe(false)
    expect("clear" in resolved.capabilities).toBe(false)
    expect(resolved.capabilities.has("wallpaper")).toBe(true)
    expect(resolved.capabilities.has("forged:admin" as SurfaceCapability)).toBe(false)
    expect(resolved.capabilities.size).toBe(1)

    // Non-iterable capabilities must fail closed without throwing
    expect(() =>
      resolveSurfaceManifest({
        surface: {
          background: "shared",
          capabilities: 42 as unknown as SurfaceCapability[],
        },
      } as SurfaceManifestBearer),
    ).not.toThrow()
    const bad = resolveSurfaceManifest({
      surface: {
        background: "shared",
        capabilities: 42 as unknown as SurfaceCapability[],
      },
    } as SurfaceManifestBearer)
    expect(bad.background).toBe("opaque")
    expect(bad.capabilities.size).toBe(0)
  })

  test("surfaceGrants fails closed on null/malformed manifests and unknown capabilities", () => {
    expect(surfaceGrants(null as unknown as ResolvedSurfaceManifest, "wallpaper")).toBe(false)
    expect(surfaceGrants({} as unknown as ResolvedSurfaceManifest, "wallpaper")).toBe(false)
    const valid = resolveSurfaceManifest({ surface: { capabilities: ["navigate"] } })
    expect(surfaceGrants(valid, "navigate")).toBe(true)
    expect(surfaceGrants(valid, "unknown:cap" as SurfaceCapability)).toBe(false)
  })
})
