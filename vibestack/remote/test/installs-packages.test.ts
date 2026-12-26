import { describe, expect, it } from "vitest";
import { installsPackages } from "../prepare.ts";

describe("install-only setup steps", () => {
  it("sees an install past the tool's own options", () => {
    expect(installsPackages("npm --prefix tools ci")).toBe(true);
    expect(installsPackages("npm --prefix=tools install")).toBe(true);
    expect(installsPackages("yarn --cwd tools install")).toBe(true);
    expect(installsPackages("yarn --cwd tools")).toBe(true);
    expect(installsPackages("pnpm --dir tools install --frozen-lockfile")).toBe(true);
    expect(installsPackages("npm --prefix tools run build")).toBe(false);
    expect(installsPackages("yarn --cwd tools build")).toBe(false);
    expect(installsPackages("npm ci && npm run build")).toBe(false);
  });
});
