import { describe, expect, test } from "vitest"
import {
  createIntegrationTelemetrySpan,
  type IntegrationObservabilityEvent,
  type IntegrationSeverity,
} from "../src/integration-observability.vibe"

describe("integration-observability hardening", () => {
  test("snapshots meta fields at span creation so later mutations cannot forge boundary/operation", () => {
    const lines: string[] = []
    const meta = { boundary: "wallet" as const, operation: "sign_tx", timeoutMs: 5000 }
    const span = createIntegrationTelemetrySpan(meta, {
      now: () => 1000,
      sink: { info: (m) => lines.push(m), warn: (m) => lines.push(m) },
    })
    ;(meta as Record<string, unknown>).boundary = "cloud"
    ;(meta as Record<string, unknown>).operation = "tampered_op"
    ;(meta as Record<string, unknown>).timeoutMs = 1
    span.success({ statusCode: 200 })

    expect(lines).toHaveLength(1)
    const payload = JSON.parse(lines[0]!.replace("[integration] ", "")) as IntegrationObservabilityEvent
    expect(payload.boundary).toBe("wallet")
    expect(payload.operation).toBe("sign_tx")
    expect(payload.timeoutMs).toBe(5000)
  })

  test("freezes event before severityForEvent and falls back to warn on invalid/prototype severity", () => {
    const warns: string[] = []
    const infos: string[] = []
    const span = createIntegrationTelemetrySpan(
      { boundary: "cloud", operation: "fetch" },
      {
        now: () => 1000,
        sink: { info: (m) => infos.push(m), warn: (m) => warns.push(m) },
        severityForEvent: (event) => {
          try {
            ;(event as unknown as Record<string, unknown>).outcome = "success"
            ;(event as unknown as Record<string, unknown>).schema = "forged"
          } catch {
            // expected when frozen
          }
          return "constructor" as unknown as IntegrationSeverity
        },
      },
    )
    span.failure({ errorKind: "upstream_down" })
    expect(infos).toHaveLength(0)
    expect(warns).toHaveLength(1)
    const payload = JSON.parse(warns[0]!.replace("[integration] ", "")) as IntegrationObservabilityEvent
    expect(payload.schema).toBe("integration_boundary_v1")
    expect(payload.outcome).toBe("failure")
  })

  test("handles non-string errorKind and non-string Error.message without throwing", () => {
    const warns: string[] = []
    const badErr = new Error("ignored")
    Object.defineProperty(badErr, "message", { value: 12345, configurable: true })
    const span = createIntegrationTelemetrySpan(
      { boundary: "mcp", operation: "call" },
      {
        now: () => 1000,
        sink: { info: () => {}, warn: (m) => warns.push(m) },
      },
    )
    expect(() =>
      span.failure({
        errorKind: 404 as unknown as string,
        error: badErr,
      }),
    ).not.toThrow()
    expect(warns).toHaveLength(1)
    const payload = JSON.parse(warns[0]!.replace("[integration] ", "")) as IntegrationObservabilityEvent
    expect(payload.errorKind).toBe("error")
  })
})
