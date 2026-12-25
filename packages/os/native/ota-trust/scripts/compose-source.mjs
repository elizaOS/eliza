import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
function inventory(directory, prefix = "") {
  const result = new Map();
  for (const item of fs
    .readdirSync(directory, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    const relative = prefix + item.name;
    const absolute = path.join(directory, item.name);
    if (item.isDirectory()) {
      for (const [name, bytes] of inventory(absolute, `${relative}/`))
        result.set(name, bytes);
    } else if (item.isFile()) result.set(relative, fs.readFileSync(absolute));
    else throw new Error("Unexpected OTA source entry");
  }
  return result;
}

/** Compose an admitted shared source tree with a host policy and compatibility tests.
 * The caller admits its reviewed source pin before calling. Every input byte is
 * content-addressed and rechecked on cache reuse; no mutable hard links are used.
 */
export function policyFieldWritten(value) {
  return value.replace(/(?:\p{Cc}|\p{Cf}|\p{Cs}|\p{Co}|\p{Cn}|\p{M}|\p{Default_Ignorable_Code_Point}|[\u11a7\u11ff\u{16fe4}]|[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180e\u180f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb\ufffc\u{E0001}\u{E0020}-\u{E007F}\u{E0100}-\u{E01EF}])/gu, "").trim().length > 0;
}

export function composeTrustSource({
  sharedSource,
  hostPolicy,
  testDirectory,
  cacheDirectory,
}) {
  const fields = Object.keys(hostPolicy ?? {}).sort().join(",");
  const excluded = hostPolicy?.runtimeExcludedAgentDirectories;
  const schemaTwo = hostPolicy?.schema === 2 &&
    fields === "cohortDomain,package,product,runtimeExcludedAgentDirectories,runtimeInventoryHeader,schema" &&
    Array.isArray(excluded) &&
    new Set(excluded).size === excluded.length &&
    excluded.every(
      (value) =>
        typeof value === "string" &&
        /^[A-Za-z0-9_@.+-]+(\/[A-Za-z0-9_@.+-]+)*$/.test(value) &&
        value.split("/").every((part) => part !== "." && part !== ".."),
    );
  const node = hostPolicy?.schema === 3 && fields === "cohortDomain,package,product,schema";
  if (!(schemaTwo || node) || Object.entries(hostPolicy).some(
    ([key, value]) =>
      key !== "schema" &&
      key !== "runtimeExcludedAgentDirectories" &&
      (typeof value !== "string" || !policyFieldWritten(value)),
  )) throw new Error("Invalid OTA host build policy");
  const encoded = Buffer.from(JSON.stringify(hostPolicy)).toString("base64url");
  const expected = inventory(sharedSource);
  if (testDirectory)
    for (const item of fs
      .readdirSync(testDirectory, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      if (!item.name.endsWith("_test.go")) continue;
      if (!item.isFile() || expected.has(item.name))
        throw new Error("Invalid or colliding OTA compatibility test");
      expected.set(
        item.name,
        fs.readFileSync(path.join(testDirectory, item.name)),
      );
    }
  const digest = createHash("sha256");
  for (const bytes of [
    Buffer.from(encoded),
    ...[...expected]
      .sort(([a], [b]) => a.localeCompare(b))
      .flatMap(([name, bytes]) => [Buffer.from(name), bytes]),
  ])
    digest.update(`${bytes.length}:`).update(bytes);
  const source = path.join(path.resolve(cacheDirectory), digest.digest("hex"));
  fs.mkdirSync(cacheDirectory, { recursive: true });
  if (!fs.existsSync(source)) {
    const temporary = fs.mkdtempSync(path.join(cacheDirectory, ".compose-"));
    try {
      for (const [name, bytes] of expected) {
        const destination = path.join(temporary, name);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.writeFileSync(destination, bytes);
      }
      try {
        fs.renameSync(temporary, source);
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY"].includes(error.code)) throw error;
      }
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  }
  if (!fs.lstatSync(source).isDirectory())
    throw new Error("Invalid OTA source cache");
  const actual = inventory(source);
  if (
    actual.size !== expected.size ||
    [...expected].some(
      ([name, bytes]) =>
        !actual.has(name) || hash(bytes) !== hash(actual.get(name)),
    )
  )
    throw new Error("Composed OTA source inventory mismatch");
  return {
    source,
    ldflags: `-X=github.com/elizaOS/eliza/packages/os/native/ota-trust.compiledHostPolicyBase64=${encoded}`,
  };
}
