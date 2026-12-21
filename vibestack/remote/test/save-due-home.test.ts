import { describe, expect, it } from "vitest";
import { saveDue, type ImageFacts } from "../image.ts";
import type { BoxFacts } from "../adopt.ts";

const now = Date.parse("2026-12-21T00:00:00Z");
const box: BoxFacts = { setup: "setup", provision: "provision", node: "26.13.1", specResults: 0, depot: "/box/.vibestack-depot" };
const image: ImageFacts = {
  ...box, name: "vs-image", savedAt: new Date(now - 7 * 3_600_000).toISOString(),
  setup: "older-setup", depot: "/home/x/.vibestack-depot",
};

describe("image save due", () => {
  it("keeps a shared-depot image however the home path ends", () => {
    expect(saveDue(image, box, now, "/home/x")).toBeNull();
    expect(saveDue(image, box, now, "/home/x/")).toBeNull();
    expect(saveDue(image, box, now, "/home/x//")).toBeNull();
    expect(saveDue(image, { ...box, depot: "/home/x/.vibestack-depot" }, now, "/home/x/")).toBe("setup");
  });
});
