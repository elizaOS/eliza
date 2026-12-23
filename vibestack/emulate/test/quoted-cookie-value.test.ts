import { describe, expect, it } from "vitest";
import { parseCookies } from "../server.ts";

describe("parseCookies quoted value", () => {
  it("strips the DQUOTE wrapping RFC 6265 allows around a cookie value", () => {
    expect(parseCookies('session="abc123"; theme=dark')).toEqual({
      session: "abc123",
      theme: "dark",
    });
    expect(parseCookies('empty=""; lone="x')).toEqual({ empty: "", lone: '"x' });
  });
});
