// spec/core/consumerContracts.md, "Story: Replace an imported Eliza contract from a reviewed consumer trace"; spec/core/consumerContracts.md, "A recorded owner heading resolves to the one current spec that holds it or to a named successor"
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readSpecs } from "vibestack/formal";
import { z } from "zod";
import { ownerResolves, type RuleRef, type Successor } from "./gen/core__consumerContracts.ts";

export function consumerNameWritten(value: string): boolean {
  return value.replace(/(?:\p{Cc}|\p{Cf}|\p{Cs}|\p{Co}|\p{Cn}|\p{M}|\p{Default_Ignorable_Code_Point}|[\u11a7\u11ff\u{16fe4}]|[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180e\u180f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb\ufffc\u{E0001}\u{E0020}-\u{E007F}\u{E0100}-\u{E01EF}])/gu, "").trim().length > 0;
}

const name = z.string().min(1).refine(consumerNameWritten);
export { name as consumerContractName };
const pinned = z.object({ sourceCommit: name });
const site = z.object({ file: name, line: z.number().int(), module: name });
const retired = z.object({ imports: z.array(site.extend({ names: z.array(name), reason: name })) });
const inventory = pinned.extend({
  imports: z.array(site.extend({
    names: z.array(z.object({ name, typeOnly: z.boolean() })),
    kind: name, text: name, v4RetiredNames: z.array(name).default([]),
  })).min(1),
  v4Reduction: z.record(name, z.unknown()),
});
const surface = pinned.extend({
  entrypoints: z.array(z.object({
    entry: name, source: name,
    exports: z.array(z.object({ name, declarations: z.array(z.object({ path: name })) })),
  })).min(1),
});
const map = pinned.extend({ sources: z.array(z.object({ source: name, spec: name, rules: z.array(name).min(1) })) });
const successors: Successor[] = [{
  replaced: { ownerSpec: "spec/core/traces.md", ownerHeading: "Expired trace progress follows the observed wall clock" },
  successor: { ownerSpec: "spec/core/traces.md", ownerHeading: "Native expiry observations retire the exact captured key" },
}];

export function consumerContracts(core = import.meta.dirname) {
  const read = (file: string): unknown => JSON.parse(readFileSync(resolve(core, "../../spec/core/baseline", file), "utf8"));
  const consumers = inventory.parse(read("core-consumers.json"));
  const api = surface.parse(read("core-public-surface.json"));
  const contracts = map.parse(read("source-contract-map.json"));
  const problems: string[] = [];
  if (consumers.sourceCommit !== api.sourceCommit || contracts.sourceCommit !== api.sourceCommit) {
    problems.push("The import, public surface and source contract baselines must pin the same producer");
  }
  const drops = Object.entries(consumers.v4Reduction).flatMap(([key, value]) => key.endsWith("Retirement") ? retired.parse(value).imports : []);
  const entries = new Map(api.entrypoints.map(entry => [`@elizaos/core${entry.entry.slice(1)}`, new Map(entry.exports.map(exp => [exp.name, exp.declarations]))]));
  const required = new Map<string, { name: string; typeOnly: boolean }>();
  for (const item of consumers.imports) {
    const at = `${item.file}:${item.line} ${item.module}`;
    const guard = item.module === "@elizaos/core/runtime/prepared-model-request";
    const entry = entries.get(guard ? "@elizaos/core" : item.module);
    if (!entry) problems.push(`${at} has no public entry`);
    const names = item.kind === "LastTypeNode"
      ? [...item.text.matchAll(/import\("[^"]+"\)\.([A-Za-z_$][\w$]*)/g)].map(found => ({ name: found[1], typeOnly: true }))
      : item.names;
    for (const { name, typeOnly } of names) {
      if (item.v4RetiredNames.includes(name)) {
        if (!drops.some(d => d.file === item.file && d.line === item.line && d.module === item.module && d.names.includes(name))) {
          problems.push(`${at} ${name} has no recorded retirement reason`);
        }
        continue;
      }
      if (name === "*" || (name === "default" && item.module.endsWith(".json")) || (name === "TrajectoryChatMessage" && item.module === "@elizaos/core")) continue;
      if ((guard && name !== "createPreparedModelRequestGuard") || !entry?.get(name)?.length) {
        problems.push(`${at} ${name} has no public declaration`);
        continue;
      }
      required.set(name, { name, typeOnly: typeOnly && (required.get(name)?.typeOnly ?? true) });
    }
  }
  const known: RuleRef[] = readSpecs(resolve(core, "../..")).flatMap(({ file, rules }) =>
    rules.map(rule => ({ ownerSpec: file, ownerHeading: rule.key.slice(rule.story.length + 3) })));
  const owners = new Map(contracts.sources.map(entry => [entry.source, entry]));
  if (owners.size !== contracts.sources.length) problems.push("A declaring source has more than one source contract");
  const declared = new Set(api.entrypoints.flatMap(entry => entry.exports.flatMap(symbol => symbol.declarations.map(d => d.path))));
  if (!declared.size) problems.push("The public surface has no declaring sources");
  for (const entry of api.entrypoints) declared.add(entry.source);
  for (const source of declared) {
    const entry = owners.get(source);
    if (!entry) problems.push(`${source} has no source contract`);
    else for (const ownerHeading of entry.rules) {
      if (!ownerResolves({ ownerSpec: entry.spec, ownerHeading }, known, successors)) {
        problems.push(`${source} has an unresolved owner in ${entry.spec}, "${ownerHeading}"`);
      }
    }
  }
  return { contractProblems: problems, imports: [...required.values()] };
}
