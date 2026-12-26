import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { boxId } from "../packs.ts";

const boatId = process.env.BOAT_ID;
afterEach(() => {
  if (boatId === undefined) delete process.env.BOAT_ID;
  else process.env.BOAT_ID = boatId;
});

describe("boxId", () => {
  it("names no box by a blank BOAT_ID, and one box by its id however padded", () => {
    process.env.BOAT_ID = "   ";
    expect(boxId()).toBe(os.hostname());
    process.env.BOAT_ID = " box-1 ";
    expect(boxId()).toBe("box-1");
  });
});
