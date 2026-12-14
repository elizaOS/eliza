import { describe, expect, it } from "vitest";
import { servedAt } from "../../util.ts";

describe("servedAt", () => {
  it("takes no address whose host is not the loopback it names", () => {
    expect(servedAt("Local: http://localhost:5173@evil.example/")).toBeUndefined();
    expect(servedAt("Local: http://localhost:99999/")).toBeUndefined();
    expect(servedAt("Local: http://localhost:5173/")).toBe("http://localhost:5173/");
  });
});
