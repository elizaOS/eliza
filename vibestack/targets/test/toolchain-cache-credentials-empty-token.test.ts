import { describe, expect, it } from "vitest";
import { cacheCredentials } from "../../toolchain.ts";

const apiUrl = "https://cache.example.com";

describe("cacheCredentials empty token", () => {
  it("supplies the stored token as before", () => {
    expect(cacheCredentials({}, [], apiUrl, { apiUrl, writeToken: "write" }).TURBO_TOKEN).toBe("write");
  });
  it("does not let an empty write token shadow the box token", () => {
    expect(cacheCredentials({}, [], apiUrl, { apiUrl, writeToken: "", boxToken: "box" }).TURBO_TOKEN).toBe("box");
    expect(cacheCredentials({ TURBO_TOKEN: "" }, [], apiUrl, { apiUrl, boxToken: "box" }).TURBO_TOKEN).toBe("box");
    expect(cacheCredentials({}, [], apiUrl, { apiUrl, writeToken: "", boxToken: "" }).TURBO_TOKEN).toBeUndefined();
  });
});
