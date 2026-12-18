import { describe, expect, it } from "vitest";
import { addressOf } from "../../remote/boat.ts";

describe("addressOf endpoint port", () => {
  it("dials no boat endpoint whose port cannot exist", () => {
    expect(addressOf({ sshEndpoint: "host:99999", ip: "1.2.3.4" })).toEqual({ host: "1.2.3.4", port: null });
    expect(addressOf({ sshEndpoint: "host:0" })).toBeNull();
    expect(addressOf({ sshEndpoint: "[::1]:22" })).toEqual({ host: "::1", port: 22 });
    expect(addressOf({ sshEndpoint: "host:2222" })).toEqual({ host: "host", port: 2222 });
  });
});
