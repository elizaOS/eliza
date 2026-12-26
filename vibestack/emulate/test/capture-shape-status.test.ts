import { describe, expect, it } from "vitest";
import { validateCapturedExchange } from "../verify.ts";

const request = { method: "GET", url: "https://example.invalid/" };
const shape = (status: number) => ({
  status,
  contentType: "application/json",
  body: { kind: "null" },
});

describe("validateCapturedExchange shape status", () => {
  it.each([200.5, 9999, 0, -1])("rejects impossible shape.status %s", (status) => {
    expect(() =>
      validateCapturedExchange({ version: 1, request, shape: shape(status) }),
    ).toThrow(/shape\.status must be an HTTP status code/);
  });

  it("accepts a real shape.status", () => {
    expect(
      validateCapturedExchange({ version: 1, request, shape: shape(201) }).shape.status,
    ).toBe(201);
  });
});
