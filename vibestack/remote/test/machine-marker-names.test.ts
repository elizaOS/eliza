import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MARKER, readMarker } from "../machine.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function marker(content: unknown) {
  const commonDir = fs.mkdtempSync(path.join(os.tmpdir(), "vs-marker-"));
  roots.push(commonDir);
  fs.writeFileSync(path.join(commonDir, MARKER), JSON.stringify(content));
  return readMarker({ commonDir });
}

describe("readMarker names", () => {
  it("names no provider or box a blank marker value does not name", () => {
    expect(marker({ provider: "  ", box: "" })).toEqual({});
    expect(marker({ provider: "\t", box: " \n" })).toEqual({});
  });

  it("keeps the provider and box a padded marker names", () => {
    expect(marker({ provider: " boat ", box: " box-1 " })).toEqual({ provider: "boat", box: "box-1" });
  });
});
