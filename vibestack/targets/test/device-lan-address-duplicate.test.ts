import { describe, expect, it } from "vitest";
import { lanAddresses } from "../../device.ts";

const entry = (address: string) => ({ address, netmask: "255.255.255.0", family: "IPv4" as const, mac: "00:00:00:00:00:00", internal: false, cidr: `${address}/24` });

describe("lanAddresses", () => {
  it("lists an address shared by two interfaces once", () => {
    expect(lanAddresses({ en0: [entry("192.168.1.5")], en1: [entry("192.168.1.5"), entry("10.0.0.2")] })).toEqual(["192.168.1.5", "10.0.0.2"]);
  });
});
