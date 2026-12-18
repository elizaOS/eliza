import { describe, expect, it } from "vitest";
import { providerFor } from "../../remote/provider.ts";
import type { MachineConfig } from "../../remote/machine.ts";

const machine: MachineConfig = {
  defaultProvider: " ssh ",
  providers: { ssh: { kind: "ssh", boxes: [] } },
  homeFiles: [],
  onUnavailable: "fail",
};

describe("remote provider name padding", () => {
  it("reads the provider past padding on the configured names", () => {
    expect(providerFor(machine, { provider: " ssh " }).name).toBe("ssh");
    expect(providerFor(machine, null).name).toBe("ssh");
    expect(providerFor({ ...machine, providers: { " ssh ": { kind: "ssh", boxes: [] } } }, { provider: "ssh" }).name).toBe("ssh");
  });
  it("falls back past a blank marker provider and still refuses an unknown one", () => {
    expect(providerFor(machine, { provider: "   " }).name).toBe("ssh");
    expect(() => providerFor(machine, { provider: " boat " })).toThrow("no remote provider is configured");
  });
});
