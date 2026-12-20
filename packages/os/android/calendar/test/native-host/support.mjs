import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");
export const tests = dirname(fileURLToPath(import.meta.url));
const external = process.env.VITEST ? undefined : process.env.ELIZA_CALENDAR_TEST_SOURCE;
const plugin = external ? join(external, "android") : resolve(tests, "../..");
export const source = join(plugin, "src/main/java/ai/eliza/plugins/calendar");
export const runtime = join(tests, "bridge-runtime/android");
export const providerSources = [
  "content/ContentResolver.java",
  "content/ContentUris.java",
  "content/ContentValues.java",
  "database/Cursor.java",
  "database/Rows.java",
].map((name) => join(runtime, name));

function cachedJson() {
  const cache = join(homedir(), ".gradle/caches/modules-2/files-2.1/org.json/json/20250517");
  return (existsSync(cache) &&
    readdirSync(cache).flatMap((hash) =>
      readdirSync(join(cache, hash))
        .filter((name) => name === "json-20250517.jar")
        .map((name) => join(cache, hash, name)),
    )[0]);
}

export const json = process.env.VITEST
  ? await (await import("../../../../test/drivers/jvm-adapter.ts")).jsonJavaArtifact()
  : process.env.ELIZA_ORG_JSON_JAR || cachedJson();
