// spec/os/browser/pageCommands.md, "Story: Run a website task step only on the page it was planned for"
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const usage = "pnpm --filter @elizaos/os qa:twins [site ...] [--run name] [--url loopback-origin] [--browse] [--json]";

async function browser() {
  const { chromium } = await import("playwright");
  const walkthrough = await import("./src/walkthrough-engine.mjs");
  return { chromium, walkthrough };
}

async function main() {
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
  const client = await import(pathToFileURL(join(checkout, "qa/agent.mjs")).href);
  if (typeof client.websiteAgentCommand !== "function") throw new Error("The emulator checkout is missing websiteAgentCommand.");
  const result = await client.websiteAgentCommand({
    sites: positionals,
    baseUrl: values.url,
    run: values.run,
    driver: values.browse ? browser : undefined,
  });
  return values.json ? JSON.stringify(result.data) : result.lines.join("\n");
}

try {
  process.stdout.write((await main()) + "\n");
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
  process.exitCode = 1;
}
