import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { isSafeExecutableValue } from "../src/utils/exec-safety.vibe"

describe("exec-safety security hardening", () => {
  it.live("rejects UNC/network paths, Windows cmd expansion/escape chars, inline comments/bangs, and C1/Bidi/line-separator controls", () =>
    Effect.promise(async () => {
      const unsafe = [
        "\\\\attacker.example\\share\\payload.exe",
        "//attacker.example/share/payload",
        "\\/attacker.example/share/payload.exe",
        "/\\attacker.example\\share\\payload.exe",
        "C:\\Windows\\System32\\%COMSPEC%",
        "C:\\Program Files\\Node\\node^exe",
        "/usr/bin/node#evil",
        "/usr/bin/node!evil",
        "/usr/bin/node\u0085",
        "/usr/bin/node\u009b",
        "/usr/bin/node\u2028evil",
        "/usr/bin/node\u2029evil",
        "/usr/bin/node\u202eexe",
        "/usr/bin/node\u2066evil",
      ]
      for (const candidate of unsafe) {
        expect(isSafeExecutableValue(candidate)).toBe(false)
      }

      // Legitimate local paths continue to pass
      expect(isSafeExecutableValue("node")).toBe(true)
      expect(isSafeExecutableValue("/usr/bin/node")).toBe(true)
      expect(isSafeExecutableValue("C:\\Program Files\\Node\\node.exe")).toBe(true)
      expect(isSafeExecutableValue("/Users/alice/My Tools/bin/tool")).toBe(true)
    }),
  )
})
