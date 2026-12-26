import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { openPermissionSettingsPromise } from "../src/utils/permission-deep-links.vibe"

describe("permission-deep-links platform detection and deps hardening", () => {
  it.live("does not misclassify iOS/Android user agents as desktop darwin/linux and guards malformed deps", () =>
    Effect.promise(async () => {
      const origProcess = Object.getOwnPropertyDescriptor(globalThis, "process")
      const origNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator")
      const opened: string[] = []
      try {
        Object.defineProperty(globalThis, "process", {
          value: { platform: undefined },
          configurable: true,
        })
        Object.defineProperty(globalThis, "navigator", {
          value: {
            userAgent:
              "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15",
          },
          configurable: true,
        })
        await openPermissionSettingsPromise("camera", {
          open: (url) => {
            opened.push(url)
          },
        })
        expect(opened).toEqual([])

        // Desktop macOS UA still resolves as darwin
        Object.defineProperty(globalThis, "navigator", {
          value: {
            userAgent:
              "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15",
          },
          configurable: true,
        })
        await openPermissionSettingsPromise("camera", {
          open: (url) => {
            opened.push(url)
          },
        })
        expect(opened).toEqual([
          "x-apple.systempreferences:com.apple.preference.security?Privacy_Camera",
        ])

        // Non-function deps.open and nullish deps do not throw TypeError
        await expect(
          openPermissionSettingsPromise("camera", null as unknown as never),
        ).resolves.toBeUndefined()
        await expect(
          openPermissionSettingsPromise("camera", {
            platform: "darwin",
            open: "not-a-fn" as unknown as never,
          }),
        ).resolves.toBeUndefined()
      } finally {
        if (origProcess) Object.defineProperty(globalThis, "process", origProcess)
        if (origNavigator) Object.defineProperty(globalThis, "navigator", origNavigator)
      }
    }),
  )
})
