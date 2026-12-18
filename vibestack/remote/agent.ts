// Which files make up the box agent, and their digest. The agent directory on
// a box is named by the digest, so an old session keeps running its own copy
// while a new one uploads the current files beside it.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const HERE = import.meta.dirname;
/** box.ts from source, box.js from the published dist. */
export const AGENT_ENTRY = fs.existsSync(path.join(HERE, "box.ts")) ? "box.ts" : "box.js";

/** Absolute paths of the agent's files: this directory's modules and bootstrap.sh, without tests or declarations. */
export function agentText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "").trim()
}

export function agentFileName(value: string): string {
  return agentText(value).replace(/\\/g, "/").replace(/^\.\//, "").split("/").at(-1)!.toLowerCase()
}

interface PlainFile { readonly name: string; readonly key: string; readonly read: string }

function plainFiles(files: readonly string[]): PlainFile[] {
  const byKey = new Map<string, PlainFile>()
  for (const file of files) {
    const plain = agentText(file).replace(/\\/g, "/").replace(/^\.\//, "")
    if (!plain) continue
    const read = fs.existsSync(file) ? file : plain
    let key: string
    try { key = fs.realpathSync(read) } catch { key = path.resolve(plain) }
    if (!byKey.has(key)) byKey.set(key, { name: agentFileName(plain), key, read })
  }
  return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key))
}

export function agentFiles(): string[] {
  return fs.readdirSync(HERE)
    .filter((name) => agentText(name) === name && /\.(?:ts|js|sh)$/.test(agentFileName(name)) && !agentFileName(name).endsWith(".d.ts") && agentFileName(name) !== "shim.sh")
    .sort((a, b) => agentFileName(a).localeCompare(agentFileName(b)))
    .map((name) => path.join(HERE, name));
}

export function agentDigest(files: readonly string[]): string {
  const hash = createHash("sha256");
  for (const file of plainFiles(files)) hash.update(file.name).update("\0").update(fs.readFileSync(file.read)).update("\0");
  return hash.digest("hex").slice(0, 16);
}

export function bootstrapDigest(files: readonly string[]): string {
  const bootstrap = plainFiles(files).find((file) => file.name === "bootstrap.sh");
  return bootstrap ? createHash("sha256").update(fs.readFileSync(bootstrap.read)).digest("hex").slice(0, 16) : "";
}
