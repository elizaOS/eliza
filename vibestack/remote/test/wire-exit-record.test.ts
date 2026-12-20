import { describe, expect, it } from "vitest";
import { decodeFromBox } from "../wire.ts";

const frame = (record: unknown) => JSON.stringify({ n: 1, t: "exit", record });
const good = { exitCode: 137, outcome: "oom", script: null, argv: ["make", "test"] };

describe("wire exit record", () => {
  it("explains no exit whose command it cannot name", () => {
    expect(decodeFromBox(frame(good))).toEqual({ n: 1, frame: { t: "exit", record: good } });
    for (const record of [
      { exitCode: 137, outcome: "oom" },
      { ...good, argv: "make test" },
      { ...good, argv: ["make", 7] },
      { ...good, script: 7 },
      { ...good, outcome: "vanished" },
    ]) {
      expect(() => decodeFromBox(frame(record))).toThrow(/unexpected frame/);
    }
  });
});
