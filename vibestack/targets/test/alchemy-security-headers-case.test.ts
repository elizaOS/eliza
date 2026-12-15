import { describe, expect, it } from "vitest";
import { securityHeaders } from "../../alchemy.ts";

describe("securityHeaders", () => {
  it("replaces a default when the override is spelled in another case", () => {
    const headers = securityHeaders({ "x-frame-options": "SAMEORIGIN" });
    expect(headers).not.toHaveProperty("X-Frame-Options");
    expect(headers["x-frame-options"]).toBe("SAMEORIGIN");
    expect(Object.keys(headers).filter((k) => k.toLowerCase() === "x-frame-options")).toHaveLength(1);
  });
  it("keeps the other defaults and adds new headers", () => {
    const headers = securityHeaders({ "X-Custom": "1" });
    expect(headers["X-Frame-Options"]).toBe("DENY");
    expect(headers["X-Custom"]).toBe("1");
    expect(securityHeaders()["X-Content-Type-Options"]).toBe("nosniff");
  });
});
