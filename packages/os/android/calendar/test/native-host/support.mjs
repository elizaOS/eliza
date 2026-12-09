import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const tests = dirname(fileURLToPath(import.meta.url));
export const plugin = resolve(tests, "../..");
export const source = process.env.ELIZA_CALENDAR_TEST_SOURCE || plugin;
const cache = join(homedir(), ".gradle/caches/modules-2/files-2.1/org.json/json/20250517");
export const json =
  process.env.ELIZA_ORG_JSON_JAR ||
  (existsSync(cache) &&
    readdirSync(cache).flatMap((hash) =>
      readdirSync(join(cache, hash))
        .filter((name) => name === "json-20250517.jar")
        .map((name) => join(cache, hash, name)),
    )[0]);
