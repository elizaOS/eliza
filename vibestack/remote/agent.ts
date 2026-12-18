// Which files make up the box agent, and their digest. The agent directory on
// a box is named by the digest, so an old session keeps running its own copy
// while a new one uploads the current files beside it.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const HERE = import.meta.dirname;
/** box.ts from source, box.js from the published dist. */
export const AGENT_ENTRY = fs.existsSync(path.join(HERE, "box.ts")) ? "box.ts" : "box.js";

/** Whether a file in this directory ships with the agent: a module or bootstrap.sh, never a test or a declaration. */
export function isAgentFile(name: string): boolean {
  return /\.(?:ts|js|sh)$/.test(name) && !name.endsWith(".d.ts") && !/\.(?:test|spec)\.(?:ts|js)$/.test(name) && name !== "shim.sh";
}

/** Absolute paths of the agent's files: this directory's modules and bootstrap.sh, without tests or declarations. */
export function agentFiles(): string[] {
  return fs.readdirSync(HERE)
    .filter(isAgentFile)
    .sort()
    .map((name) => path.join(HERE, name));
}

export function agentDigest(files: readonly string[]): string {
  const hash = createHash("sha256");
  for (const file of files) hash.update(path.basename(file)).update("\0").update(fs.readFileSync(file)).update("\0");
  return hash.digest("hex").slice(0, 16);
}

export function bootstrapDigest(files: readonly string[]): string {
  const bootstrap = files.find((file) => path.basename(file) === "bootstrap.sh");
  return bootstrap ? createHash("sha256").update(fs.readFileSync(bootstrap)).digest("hex").slice(0, 16) : "";
}
