import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyPkceS256 } from "../server.ts";

const challengeFor = (v: string) =>
  createHash("sha256").update(v, "ascii").digest("base64url");

describe("verifyPkceS256 verifier shape", () => {
  it("accepts an RFC 7636 verifier and refuses short or illegal ones", () => {
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    expect(verifyPkceS256(verifier, challengeFor(verifier))).toBe(true);
    for (const bad of ["", "a", "short-verifier", "a".repeat(129), `${"a".repeat(42)}!`]) {
      expect(verifyPkceS256(bad, challengeFor(bad))).toBe(false);
    }
  });
});
