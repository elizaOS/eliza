import { describe, expect, it } from "vitest";
import { parseReservation } from "../box.ts";

const real = '{"pid":42,"group":43,"boot":"b1","bytes":8589934592,"asked":8589934592,"worktree":"/w","argv":["node"],"started":1700000000000}';

describe("reservation file parsing", () => {
  it("kills no group a reservation file cannot name as one session", () => {
    expect(parseReservation(real)).toEqual({ pid: 42, group: 43, boot: "b1", bytes: 8589934592, asked: 8589934592, worktree: "/w", argv: ["node"], started: 1700000000000 });
    for (const group of ["1", "-5", "0", "43.5", '"43"']) {
      expect(parseReservation(real.replace('"group":43', `"group":${group}`))?.group).toBeUndefined();
    }
    expect(parseReservation(real.replace('"asked":8589934592', '"asked":1e999'))?.asked).toBeUndefined();
    expect(parseReservation(real.replace('"bytes":8589934592', '"bytes":-1'))).toBeNull();
    expect(parseReservation(real.replace('"bytes":8589934592', '"bytes":1e999'))).toBeNull();
    expect(parseReservation(real.replace('"started":1700000000000', '"started":0'))).toBeNull();
    expect(parseReservation(real.replace('"pid":42', '"pid":0'))).toBeNull();
    expect(parseReservation("not json")).toBeNull();
  });
});
