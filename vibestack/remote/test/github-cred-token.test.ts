import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { githubCredConfig } from "../box.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-cred-token-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe("github credential config", () => {
  it("hands git no token that carries whitespace into the credential protocol", () => {
    expect(githubCredConfig("abc\nusername=evil", root)).toEqual({ args: [], env: {} });
    expect(githubCredConfig("abc def", root)).toEqual({ args: [], env: {} });
    expect(githubCredConfig("   ", root)).toEqual({ args: [], env: {} });
    expect(githubCredConfig("  abc  ", root).env).toEqual({ VS_GIT_TOKEN: "abc" });
  });
});
