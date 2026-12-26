import { realpathSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { answerAppDir } from "../../device.ts";

describe("the app dir answer", () => {
  it("answers a localhost host written with its root dot", () => {
    let handler: ((req: never, res: never, next: () => void) => void) | undefined;
    const server = { config: { root: process.cwd(), base: "/" }, middlewares: { use: (fn: never) => { handler = fn; } } };
    answerAppDir().configureServer?.(server as never);
    let ended: string | undefined;
    let nexted = false;
    handler?.({ url: "/__vibestack/app-dir", headers: { host: "localhost.:3000" }, socket: { remoteAddress: "127.0.0.1" } } as never, { end: (value: string) => { ended = value; } } as never, () => { nexted = true; });
    expect(nexted).toBe(false);
    expect(ended).toBe(realpathSync(process.cwd()));
  });
});
