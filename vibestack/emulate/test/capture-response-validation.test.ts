import { describe, expect, it } from "vitest";
import { validateCapturedExchange } from "../verify.ts";

const shape = { status: 200, contentType: "application/json", body: { kind: "null" } };
const request = { method: "GET", url: "https://example.invalid/" };

describe("validateCapturedExchange response", () => {
  it("rejects captures with no response object", () => {
    expect(() => validateCapturedExchange({ version: 1, request, shape })).toThrow(
      /missing response object/,
    );
  });

  it("rejects captures with a non-integer response status", () => {
    expect(() =>
      validateCapturedExchange({
        version: 1,
        request,
        response: { status: "ok", contentType: "application/json", headers: {} },
        shape,
      }),
    ).toThrow(/response\.status must be an integer/);
  });
});
