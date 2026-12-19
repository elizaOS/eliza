import { describe, expect, it } from "vitest";
import { cacheCredentials } from "../../toolchain.ts";

const credentials = { apiUrl: "https://cache.example", writeToken: "tok" };

describe("cacheCredentials endpoint spelling", () => {
  it("supplies the token for the exact endpoint as before", () => {
    expect(cacheCredentials({}, [], "https://cache.example", credentials).TURBO_TOKEN).toBe("tok");
    expect(cacheCredentials({ TURBO_API: "https://other.example" }, [], undefined, credentials).TURBO_TOKEN).toBeUndefined();
  });
  it("treats an empty TURBO_API as unset and a trailing slash as the same endpoint", () => {
    expect(cacheCredentials({ TURBO_API: "" }, [], "https://cache.example", credentials).TURBO_TOKEN).toBe("tok");
    expect(cacheCredentials({ TURBO_API: "https://cache.example/" }, [], undefined, credentials).TURBO_TOKEN).toBe("tok");
    expect(cacheCredentials({ TURBO_API: "https://other.example/" }, [], undefined, credentials).TURBO_TOKEN).toBeUndefined();
  });
});
