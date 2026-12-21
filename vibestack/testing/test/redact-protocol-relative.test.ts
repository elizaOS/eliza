import { expect, test } from "vitest";
import { redactUrl } from "../../redact.ts";

test("a protocol-relative url keeps its form while its secret is redacted", () => {
  expect(redactUrl("//cdn.example/lib.js?token=abc123")).toBe("//cdn.example/lib.js?token=[REDACTED]");
  expect(redactUrl("/lib.js?token=abc123")).toBe("/lib.js?token=[REDACTED]");
});
