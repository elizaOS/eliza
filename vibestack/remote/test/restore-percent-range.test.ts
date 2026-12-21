import { describe, expect, it } from "vitest";
import { restored } from "../prepare.ts";

describe("restored", () => {
  it("reports a hydration percent inside 0-100 however boat spells it", async () => {
    const said: string[] = [];
    const known = JSON.stringify({ sandbox: { hydrated: false, hydration: { percent: 150 } } });
    await restored(
      { cli: "vibestack-no-such-boat-cli", say: (text) => said.push(text), stop: new Promise(() => {}), known },
      60_000,
      1,
    );
    expect(said.join("")).toContain("(100%)");
    expect(said.join("")).not.toContain("150%");
  });
});
