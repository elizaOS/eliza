import path from "node:path";
import { describe, expect, it } from "vitest";
import { unstaged } from "../../units.ts";

describe("unstaged", () => {
  it("takes back only the named spec's generated files, not a dotted sibling's", () => {
    const root = "/proj";
    const staged = new Map([
      [path.join(root, "gen/chat.ts"), ""],
      [path.join(root, "gen/chat.effect.ts"), ""],
      [path.join(root, "gen/chat.reflect.qnt"), ""],
      [path.join(root, "gen/chat.admin.ts"), ""],
      [path.join(root, "gen/chat.admin.effect.ts"), ""],
      [path.join(root, "gen/other.ts"), ""],
      [path.join(root, "src/chat.ts"), ""],
    ]);
    unstaged(root, "chat", staged);
    expect([...staged.keys()]).toEqual([
      path.join(root, "gen/chat.admin.ts"),
      path.join(root, "gen/chat.admin.effect.ts"),
      path.join(root, "gen/other.ts"),
      path.join(root, "src/chat.ts"),
    ]);
  });
});
