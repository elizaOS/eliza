// spec/os/browser/pageCommands.md, "Story: Run a website task step only on the page it was planned for"
import { isAbsolute, join } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

// eslint-disable-next-line no-control-regex
export function twinsNameText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function twinsNameSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const twinsNameValueIdFields = new Set(["kind", "type", "status", "source"])
const twinsNameValueSourceFields = new Set([])
export function twinsNameValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (twinsNameValueIdFields.has(field)) return twinsNameText(value)
    if (twinsNameValueSourceFields.has(field)) return twinsNameSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(twinsNameValue(item, depth + 1, seen, field))
    return items
  }
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return value
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const plain: Record<string, unknown> = {}
    seen.set(value, plain)
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const clean = twinsNameText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (twinsNameValueIdFields.has(field) || twinsNameValueSourceFields.has(field)) ? field : clean
      const cleaned = twinsNameValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function twinsNameName(value: unknown): string {
  return typeof value === "string" ? twinsNameText(value) : ""
}

const usage = "pnpm --filter @elizaos/os qa:twins [site ...] [--run name] [--url loopback-origin] [--browse] [--json]";

async function browser() {
  const { chromium } = await import("playwright");
  const walkthrough = await import("./src/walkthrough-engine.mjs");
  return { chromium, walkthrough };
}

interface WebsiteAgent {
  websiteAgentCommand(options: {
    sites: readonly string[];
    baseUrl: string | undefined;
    run: string | undefined;
    driver: typeof browser | undefined;
  }): Promise<unknown>;
}

function isWebsiteAgent(value: unknown): value is WebsiteAgent {
  const plain = twinsNameValue(value) as WebsiteAgent | null;
  return typeof plain === "object" && plain !== null && typeof plain.websiteAgentCommand === "function";
}

function formatResponse(rawValue: unknown, json: boolean): string {
  const value = twinsNameValue(rawValue);
  if (
    typeof value !== "object" || value === null ||
    !("data" in value) || typeof value.data !== "object" || value.data === null ||
    !("lines" in value) || !Array.isArray(value.lines) || !value.lines.every((line) => typeof line === "string")
  ) {
    throw new Error("The emulator checkout returned an invalid website agent response.");
  }
  return json ? JSON.stringify(value.data) : value.lines.join("\n");
}

async function main(): Promise<string> {
  const { positionals, values: rawValues } = parseArgs({
    args: process.argv.slice(2).map((arg) => arg.startsWith("-") ? twinsNameText(arg) : arg),
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      run: { type: "string" },
      url: { type: "string" },
      browse: { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  const values = twinsNameValue(rawValues) as typeof rawValues;
  if (values.help) return usage;
  const checkout = process.env.VIBESTACK_EMULATORS_DIR;
  if (!checkout || !isAbsolute(checkout)) {
    throw new Error("Set VIBESTACK_EMULATORS_DIR to the absolute path of a trusted vibestack-emulators checkout.");
  }
  const client: unknown = await import(pathToFileURL(join(checkout, "qa/agent.mjs")).href);
  if (!isWebsiteAgent(client)) throw new Error("The emulator checkout is missing websiteAgentCommand.");
  const result = await (twinsNameValue(client) as WebsiteAgent).websiteAgentCommand({
    sites: positionals,
    baseUrl: values.url,
    run: values.run,
    driver: values.browse ? browser : undefined,
  });
  return formatResponse(result, values.json === true);
}

if (import.meta.main) try {
  process.stdout.write((await main()) + "\n");
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
  process.exitCode = 1;
}
