import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { deserialize } from "node:v8";
import { check, ConformanceError, replay, type Found, type Oracle } from "./conformance.ts";
import { profile, type TestProfile } from "./testing/profile.ts";

const DRIVERS = "test/drivers";
const COUNTEREXAMPLES = "test/counterexamples";
const decimalInt = (_key: string, value: unknown) => typeof value === "bigint" ? value.toString() : value;

function problemText(text: string): string {
  return text.trim() ? text : "the driver failed without an error message";
}

function errorDetail(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    const text = JSON.stringify(value, decimalInt);
    return text && text.length <= 160 ? text : `${(text ?? String(value)).slice(0, 157)}...`;
  } catch {
    return String(value);
  }
}

export function errorText(error: unknown, seen: ReadonlySet<object> = new Set()): string {
  if (error instanceof Error) {
    if (seen.has(error)) return "";
    const cause = "cause" in error ? error.cause : undefined;
    const causeText = cause === undefined ? "" : errorText(cause, new Set([...seen, error]));
    const suffix = causeText ? ` (cause: ${causeText})` : "";
    if (error.message.trim()) return `${error.message}${suffix}`;
    const tag = "_tag" in error && typeof error._tag === "string" && error._tag.trim() ? error._tag.trim() : "";
    const label = tag || (error.name && error.name !== "Error" ? error.name : "");
    if (!label) return causeText ? `cause: ${causeText}` : "";
    const details = Object.entries(error)
      .filter(([key, value]) => key !== "_tag" && key !== "message" && key !== "cause" && !(key === "name" && (!tag || value === tag || value === "Error")) && value !== undefined)
      .slice(0, 4)
      .map(([key, value]) => `${key}=${errorDetail(value)}`)
      .join(", ");
    return `${details ? `${label}: ${details}` : label}${suffix}`;
  }
  return String(error);
}

async function main(name: string, foundInput: string, mode: TestProfile) {
  const root = process.cwd(), saved = `${COUNTEREXAMPLES}/${name}`;
  const found: Found<any> = foundInput === "-"
    ? deserialize(fs.readFileSync(0))
    : JSON.parse(fs.readFileSync(foundInput, "utf8"));
  const oracle: Oracle<any, any> = await import(pathToFileURL(path.join(root, "gen", `${name}.ts`)).href);
  const { driver, options = {} } = await import(pathToFileURL(path.join(root, DRIVERS, `${name}.ts`)).href);
  if (!driver) throw new Error(`${DRIVERS}/${name}.ts exports no \`driver\``);
  const { seed, runs } = profile(mode), walks = Math.min(options.walks ?? Infinity, runs);
  try {
    const savedDir = path.join(root, saved);
    const files = fs.existsSync(savedDir) ? fs.readdirSync(savedDir).filter((f) => f.endsWith(".json")).sort() : [];
    for (const file of files) await replay(oracle, found, driver, JSON.parse(fs.readFileSync(path.join(savedDir, file), "utf8")).trace, options, `${saved}/${file}`);
    const { plans, journeys, probes, coverage, receipts } = await check(oracle, found, driver, { ...options, seed, walks });
    const parts = [
      [files.length, "saved counterexamples"],
      [plans, plans === 1 ? "model path" : "model paths"],
      [journeys, "journeys"],
      [probes, "malformed inputs"],
      [walks, `walks of seed ${seed}`],
    ].filter(([n]) => n).map((p) => p.join(" ")).concat(receipts === undefined ? [] : [`${receipts} receipts compared`]);
    const cov = coverage.total
      ? `(${coverage.accepted.length}/${coverage.total} transitions accepted, ${coverage.refused.length}/${coverage.total} refused${coverage.uncovered.length ? `; uncovered: ${coverage.uncovered.join(", ")}` : ""})`
      : "";
    return [parts.join(", "), cov].filter(Boolean).join(" ") || "driver comparisons";
  } catch (error) {
    if (!(error instanceof ConformanceError) || error.origin === "replay") throw error;
    const file = `${saved}/${createHash("sha256").update(JSON.stringify(error.trace, decimalInt)).digest("hex").slice(0, 12)}.json`;
    fs.mkdirSync(path.join(root, saved), { recursive: true });
    fs.writeFileSync(path.join(root, file), `${JSON.stringify({ origin: error.origin, seed, trace: error.trace }, decimalInt, 2)}\n`);
    throw new Error(`${error.message}\nSeed: ${seed}\nSaved as ${file}, which is replayed first from now on.`, { cause: error });
  } finally {
    if (typeof driver[Symbol.asyncDispose] === "function") await driver[Symbol.asyncDispose]();
    else if (typeof driver[Symbol.dispose] === "function") driver[Symbol.dispose]();
  }
}

if (import.meta.main) {
  const verdict = await main(process.argv[2], process.argv[3], process.argv[4] === "nightly" ? "nightly" : "normal")
    .then((summary) => ({ summary }), (error) => ({ problem: problemText(errorText(error)) }));
  if ("problem" in verdict) process.exitCode ||= 1;
  process.stderr.write("", () => {
    process.stdout.write(`\n${JSON.stringify(verdict)}\n`, () => process.exit());
  });
}
