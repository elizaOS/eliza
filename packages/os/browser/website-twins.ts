// spec/os/browser/pageCommands.md, "Story: Run a website task step only on the page it was planned for"
import { isAbsolute, join } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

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
  return typeof value === "object" && value !== null && "websiteAgentCommand" in value &&
    typeof value.websiteAgentCommand === "function";
}

function formatResponse(value: unknown, json: boolean): string {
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
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      run: { type: "string" },
      url: { type: "string" },
      browse: { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  if (values.help) return usage;
  const checkout = process.env.VIBESTACK_EMULATORS_DIR;
  if (!checkout || !isAbsolute(checkout)) {
    throw new Error("Set VIBESTACK_EMULATORS_DIR to the absolute path of a trusted vibestack-emulators checkout.");
  }
  const client: unknown = await import(pathToFileURL(join(checkout, "qa/agent.mjs")).href);
  if (!isWebsiteAgent(client)) throw new Error("The emulator checkout is missing websiteAgentCommand.");
  const result = await client.websiteAgentCommand({
    sites: positionals,
    baseUrl: values.url,
    run: values.run,
    driver: values.browse ? browser : undefined,
  });
  return formatResponse(result, values.json === true);
}

try {
  process.stdout.write((await main()) + "\n");
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
  process.exitCode = 1;
}
