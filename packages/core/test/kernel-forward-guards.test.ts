import { describe, expect, it } from "vitest";
import { forward, forwardAsync } from "../src/runtime/kernel.vibe";

describe("kernel forward/forwardAsync guards", () => {
  it("ignores prototype-polluting method names (__proto__, constructor, prototype)", () => {
    class Host {
      target: Record<string, unknown> = {
        ping: () => "pong",
      };
    }

    const origConstructor = Host.prototype.constructor;
    forward(Host.prototype, ["__proto__", "constructor", "prototype", "ping"], (self: Host) => self.target);
    forwardAsync(Host.prototype, ["__proto__", "constructor", "prototype"], (self: Host) => self.target);

    expect(Host.prototype.constructor).toBe(origConstructor);
    expect(Object.prototype.hasOwnProperty.call(Host.prototype, "__proto__")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(Host.prototype, "prototype")).toBe(false);
    expect((new Host() as unknown as { ping: () => string }).ping()).toBe("pong");
  });

  it("throws informative TypeError when target is null/undefined or method is missing", async () => {
    class Host {
      target: Record<string, unknown> | null = null;
    }

    forward(Host.prototype, ["syncOp"], (self: Host) => self.target as unknown as object);
    forwardAsync(Host.prototype, ["asyncOp"], (self: Host) => self.target as unknown as object);

    const host = new Host() as unknown as { syncOp: () => unknown; asyncOp: () => Promise<unknown> };
    expect(() => host.syncOp()).toThrow(/Cannot forward "syncOp": target is not available/);
    await expect(host.asyncOp()).rejects.toThrow(/Cannot forward "asyncOp": target is not available/);

    (host as unknown as Host).target = { syncOp: 123, asyncOp: "nope" };
    expect(() => host.syncOp()).toThrow(/Cannot forward "syncOp": target method is not a function/);
    await expect(host.asyncOp()).rejects.toThrow(/Cannot forward "asyncOp": target method is not a function/);
  });
});
