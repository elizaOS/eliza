import { describe, expect, it } from "vitest";
import { findSecrets, redactPayload } from "../../redact.ts";

describe("redacting a shape descriptor", () => {
  it("keeps shape fields named like secrets, which hold only type tags", () => {
    const shape = {
      kind: "object",
      fields: {
        token: { kind: "string", volatile: "signature" },
        password: { kind: "string" },
        count: { kind: "number", volatile: "unix-timestamp" },
      },
    };
    const scrubbed = redactPayload({ responseShape: shape });
    expect(scrubbed.responseShape).toEqual(shape);
    expect(scrubbed.responseShape).not.toBe(shape);
    expect(findSecrets(scrubbed)).toEqual([]);
  });

  it("keeps a response shape body while still scrubbing its content type", () => {
    const shape = {
      status: 200,
      contentType: "application/json; token=ghp_1234567890abcdefghij",
      body: { kind: "object", fields: { token: { kind: "string" } } },
    };
    const scrubbed = redactPayload(shape);
    expect(scrubbed.body).toEqual(shape.body);
    expect(scrubbed.contentType).not.toContain("ghp_1234567890abcdefghij");
  });

  it("still redacts real secret values and a shape held under a secret key", () => {
    expect(redactPayload({ token: "abc123", nested: { apiKey: "xyz789" } })).toEqual({
      token: "[REDACTED]",
      nested: { apiKey: "[REDACTED]" },
    });
    expect(redactPayload({ token: { kind: "string" } })).toEqual({ token: { kind: "[REDACTED]" } });
  });

  it("does not overflow on a cyclic shape-like object", () => {
    const cyclic: { kind: string; fields: Record<string, unknown> } = { kind: "object", fields: {} };
    cyclic.fields.self = cyclic;
    expect(redactPayload(cyclic)).toEqual({ kind: "object", fields: { self: "[Circular]" } });
    expect(findSecrets(cyclic)).toEqual([]);
  });
});
