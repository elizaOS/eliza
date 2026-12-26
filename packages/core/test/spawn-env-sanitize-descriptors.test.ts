import { describe, expect, it } from "vitest";
import { sanitizeSpawnEnv } from "../src/security/spawn-env-policy.vibe";

describe("sanitizeSpawnEnv descriptor and null safety", () => {
  it("skips blocked keys and accessor properties without invoking getters", () => {
    let blockedCalls = 0;
    let safeGetterCalls = 0;
    const env = { APP_ENV: "prod", NODE_OPTIONS: "--require=evil" } as Record<string, string | undefined>;
    Object.defineProperty(env, "LD_PRELOAD", {
      enumerable: true,
      get() {
        blockedCalls += 1;
        return "/tmp/evil.so";
      },
    });
    Object.defineProperty(env, "SAFE_GETTER", {
      enumerable: true,
      get() {
        safeGetterCalls += 1;
        return "computed";
      },
    });

    const sanitized = sanitizeSpawnEnv(env);
    expect(blockedCalls).toBe(0);
    expect(safeGetterCalls).toBe(0);
    expect(sanitized).toEqual({ APP_ENV: "prod" });
    expect("LD_PRELOAD" in sanitized).toBe(false);
    expect("NODE_OPTIONS" in sanitized).toBe(false);
    expect("SAFE_GETTER" in sanitized).toBe(false);
  });

  it("returns an empty object for null/undefined inputs without throwing", () => {
    expect(sanitizeSpawnEnv(null as unknown as Record<string, string | undefined>)).toEqual({});
    expect(sanitizeSpawnEnv(undefined as unknown as Record<string, string | undefined>)).toEqual({});
  });
});
