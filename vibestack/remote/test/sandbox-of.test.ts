import { describe, expect, it } from "vitest";
import { sandboxOf } from "../box.ts";

const stayOn = (argv: string[]) => ({ argv }) as Parameters<typeof sandboxOf>[0];

describe("stay-on sandbox parsing", () => {
  it("names no sandbox a stay-on command does not name alone", () => {
    expect(sandboxOf(stayOn(["boat", "extend", "box-1"]))).toBe("box-1");
    expect(sandboxOf(stayOn(["/usr/local/bin/boat", "extend", "box-1"]))).toBe("box-1");
    expect(sandboxOf(stayOn(["boat", "extend", "box-1", "box-2"]))).toBeUndefined();
    expect(sandboxOf(stayOn(["boat", "extend", "box-1", "--json"]))).toBeUndefined();
    expect(sandboxOf(stayOn(["boat", "extend"]))).toBeUndefined();
    expect(sandboxOf(stayOn(["boat", "extend", "self"]))).toBeUndefined();
  });
});
