import { describe, expect, it } from "vitest";
import { parseCommandPort } from "../src/device.ts";

describe("parseCommandPort", () => {
  it("probes no port from a fractional port", () => {
    expect(parseCommandPort("vite --port 5173.5")).toBeUndefined();
    expect(parseCommandPort("vite --port=5173")).toBe(5173);
    expect(parseCommandPort("vite -p 5173 --host")).toBe(5173);
  });
});
