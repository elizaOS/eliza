import { describe, expect, it } from "vitest";
import { decodeToBox } from "../wire.ts";

const frame = (token: unknown) => JSON.stringify({ n: 1, t: "token", token });

describe("wire token", () => {
  it("fetches with no token the client did not actually send", () => {
    expect(decodeToBox(frame(null))).toMatchObject({ n: 1, frame: { t: "token", token: null } });
    expect(decodeToBox(frame("gho_example"))).toMatchObject({ n: 1, frame: { t: "token", token: "gho_example" } });
    for (const token of ["", "   ", "\t\n", 42, {}]) {
      expect(() => decodeToBox(frame(token))).toThrow(/unexpected frame/);
    }
  });
});
