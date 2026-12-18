import { describe, expect, it } from "vitest";
import { stoppedToDelete } from "../../remote/cli.ts";

const HOUR = 3_600_000;
const now = 100 * HOUR;
const box = (name: string, stoppedAt: number) => ({ name, state: "stopped", detail: `vs wt ${name}`, stoppedAt });

describe("stoppedToDelete", () => {
  it("deletes no stopped sandbox by an age that cannot be read", () => {
    const boxes = [box("old", now - 30 * HOUR), box("recent", now - 2 * HOUR), box("unreadable", Number.NEGATIVE_INFINITY), box("gone", now - HOUR)];
    const worktrees: Record<string, string> = { gone: "/w/removed", recent: "/w/live" };
    const picked = (at: number, afterMs: number) =>
      stoppedToDelete(boxes, (id) => worktrees[id], (worktree) => worktree === "/w/live", at, afterMs).map((b) => b.name);
    expect(picked(now, 24 * HOUR)).toEqual(["old", "gone"]);
    expect(picked(now, -HOUR)).toEqual(["gone"]);
    expect(picked(now, Number.NaN)).toEqual(["gone"]);
    expect(picked(Number.NaN, 24 * HOUR)).toEqual(["gone"]);
  });
});
