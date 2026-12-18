import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readStudioConfig } from "../../studio/src/preview.ts";

describe("studio overrides", () => {
  const root = (studio: unknown) => {
    const dir = mkdtempSync(join(tmpdir(), "studio-override-"));
    writeFileSync(join(dir, "vibestack.json"), JSON.stringify({ studio }));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ vibestack: { studio: { dev: "pnpm dev" } } }));
    return dir;
  };

  it("falls back past an override that names nothing", () => {
    expect(readStudioConfig(root({}))).toEqual({ dev: "pnpm dev" });
    expect(readStudioConfig(root({ dev: "  " }))).toEqual({ dev: "pnpm dev" });
    expect(readStudioConfig(root({ components: false }))).toEqual({ components: false });
  });
});
