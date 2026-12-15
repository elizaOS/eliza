// The manifest of what a publish changed since the agent last synced, and the prompt that hands it to an agent.
import fs from "node:fs";
import path from "node:path";
import { parseSpec, readSpecs, specName, type Spec } from "../../parse.ts";
import { dependencies } from "../../review.ts";
import { codeDirs, danglingCitations, filesUnder } from "../../util.ts";
import { specDirOf } from "./graph.ts";
import { edits, itemsOf, nodeId, nodesOfOutline, outlineOf, SIGN } from "./markdown.ts";

// --- identity: which node of the baseline a node of the current specs is -----------------------------

/** A story or rule, in one spec, under the key the review ledger uses (review.ts, `pendingKey`). */
export interface Node { id: string; file: string; key: string; kind: "story" | "rule"; parent?: string; heading: string; prose: string; quint: string }
const collapse = (s: string) => s.replace(/\s+/g, " ").trim();

/** The stories and rules of a spec's text; rules before the first story belong to no story. */
export function nodesOf(file: string, text: string): Node[] {
  return nodesOfOutline(file, outlineOf(file, text)).flatMap(({ id, key, story, rule, parent }): Node[] => {
    if (!rule) return story.origin ? [{ id, file, key, kind: "story", heading: story.title.trim(), prose: collapse(story.body), quint: "" }] : [];
    const items = itemsOf(rule.body);
    return [{
      id, file, key, kind: "rule", parent, heading: rule.title.trim(),
      prose: collapse(items.filter((i) => !i.quint).map((i) => i.text).join("\n")),
      quint: items.filter((i) => i.quint).map((i) => i.text.split("\n").map((l) => l.trimEnd()).join("\n").trim()).join("\n\n"),
    }];
  });
}

/** Which baseline node each current node is, or null for one added since. */
export type Ids = Record<string, string | null>;

// --- the manifest ---------------------------------------------------------------------------------

export interface Change {
  action: "added" | "deleted" | "changed";
  kind: "spec" | "story" | "rule";
  spec: string;
  key: string;
  /** What happened to it: "renamed from …", "prose", "quint", "moved", … */
  what: string[];
  /** What the agent must do about it. */
  todo: string[];
}
export interface Manifest {
  published: string;
  changes: Change[];
  /** Specs whose generated code and proofs are rebuilt, and why. */
  regenerate: { spec: string; gen: string; why: string }[];
  /** Hand-written code that imports a regenerated module: the `types` stage checks it against the new contract. */
  code: string[];
  /** Tests and shell code that cite a story or rule the specs no longer have. */
  citations: string[];
}

const TODO = {
  storyAdded: "Story → rules: write one ### rule for each thing it requires, each with its Quint; add a `sometimes` rule for each new kind of state it makes possible",
  storyChanged: "Check that its rules say everything the story now asks for; write the missing ones",
  storyDeleted: "Check that its rules moved with it or went too, and that nothing relies on what they defined",
  ruleAdded: "Rule → model: write Quint that says exactly what the sentence says, and no more",
  ruleFormal: "Read its prose and Quint and make sure they say the same",
  prose: "Rule → model: if the meaning changed, change the Quint to match; if only the wording changed, leave it",
  quint: "Model → rule: rewrite the sentence so that a reader of the prose alone is not misled",
  both: "Prose and Quint both changed: make sure they moved to the same place",
  regrouped: "Check that it belongs to its new story, and that the story it left still has the rules it needs",
  respec: "It moved to another spec: import, or move with it, the definitions it relies on and that rely on it",
  renamed: "Its heading changed, so its review key did: cite it by the new heading in tests and src/",
  ruleDeleted: "Check that no story still depends on it",
};

const specsOf = (root: string, texts: Record<string, string>, specDir: string): Spec[] => {
  try { return readSpecs(root, texts); } catch {
    return Object.entries(texts).flatMap(([file, text]) => { try { return [parseSpec(root, file, text, specDir)]; } catch { return []; } });
  }
};

/** What changed between the specs as the agent last synced them and as they are now, with what each change asks for. */
export function manifestOf(root: string, baseline: Record<string, string>, current: Record<string, string>, ids: Ids): Manifest {
  const specDir = specDirOf(root);
  const before = Object.entries(baseline).flatMap(([f, t]) => nodesOf(f, t));
  const after = Object.entries(current).flatMap(([f, t]) => nodesOf(f, t));
  const was = new Map(before.map((n) => [n.id, n]));
  const baseOf = (n: Node) => { const b = n.id in ids ? ids[n.id] : n.id; return b === null ? undefined : was.get(b); };
  const changes: Change[] = [];
  const add = (c: Omit<Change, "todo">, todo: string[]) => changes.push({ ...c, todo });

  for (const f of Object.keys(current)) if (!(f in baseline)) add({ action: "added", kind: "spec", spec: f, key: f, what: [] }, ["A new spec: its stories and rules are listed below"]);
  for (const f of Object.keys(baseline)) if (!(f in current)) add({ action: "deleted", kind: "spec", spec: f, key: f, what: [] }, ["The spec and proof file are gone: review its removal and code in src/ and tests that import gen/" + specName(f, specDir) + ".ts or cite it"]);
  for (const [file, text] of Object.entries(current)) if (file in baseline && text !== baseline[file]) {
    const was = outlineOf(file, baseline[file]);
    const now = outlineOf(file, text);
    if (was.title !== now.title || was.body !== now.body) add({ action: "changed", kind: "spec", spec: file, key: file, what: ["title or introduction"] }, ["Review the spec's title, introduction and links to other specs"]);
  }

  // Order: each list of siblings, as baseline ids, against the same list in the baseline.
  const byId = new Map(after.map((n) => [n.id, n]));
  const baseId = (n: Node | undefined) => (n ? baseOf(n)?.id : undefined);
  const group = (nodes: Node[], key: (n: Node) => string | undefined, id: (n: Node) => string) => {
    const lists = new Map<string, string[]>();
    for (const n of nodes) { const k = key(n); if (k) lists.set(k, [...(lists.get(k) ?? []), id(n)]); }
    return lists;
  };
  const beforeKids = group(before, (n) => n.parent ?? n.file, (n) => n.id);
  const shuffled = new Set<string>();
  for (const [k, list] of group(after.filter((n) => baseId(n)), (n) => (n.parent ? baseId(byId.get(n.parent)) : n.file), (n) => baseId(n)!)) {
    const original = (beforeKids.get(k) ?? []).filter((id) => list.includes(id));
    for (const e of edits(original, list.filter((id) => original.includes(id)))) if (e.op === "+") shuffled.add(e.item);
  }

  const gone = new Set(before.map((n) => n.id));
  const quintChanged = new Set<string>();
  for (const n of after) {
    const b = baseOf(n);
    if (!b) {
      add({ action: "added", kind: n.kind, spec: n.file, key: n.key, what: [] }, [n.kind === "story" ? TODO.storyAdded : n.quint ? TODO.ruleFormal : TODO.ruleAdded]);
      continue;
    }
    gone.delete(b.id);
    const what: string[] = [];
    const todo: string[] = [];
    if (b.heading !== n.heading) { what.push(`renamed from "${b.heading}"`); todo.push(TODO.renamed); }
    if (b.file !== n.file) { what.push(`moved from ${b.file}`); todo.push(TODO.respec); }
    const parentBase = n.parent ? baseId(byId.get(n.parent)) : undefined;
    if (n.kind === "rule" && b.file === n.file && parentBase !== b.parent) { what.push(`moved from "${was.get(b.parent!)?.heading ?? "the top"}"`); todo.push(TODO.regrouped); }
    else if (shuffled.has(b.id)) what.push("reordered");
    const prose = b.prose !== n.prose, quint = b.quint !== n.quint;
    if (prose) what.push(n.kind === "story" ? "text" : "prose");
    if (quint) { what.push("quint"); quintChanged.add(b.id); }
    if (n.kind === "story" && prose) todo.push(TODO.storyChanged);
    if (n.kind === "rule") todo.push(...(prose && quint ? [TODO.both] : prose ? [TODO.prose] : quint ? [TODO.quint] : []));
    if (what.length) add({ action: "changed", kind: n.kind, spec: n.file, key: n.key, what }, todo);
  }
  for (const id of gone) {
    const b = was.get(id)!;
    add({ action: "deleted", kind: b.kind, spec: b.file, key: b.key, what: [] }, [b.kind === "story" ? TODO.storyDeleted : TODO.ruleDeleted]);
    if (b.kind === "rule") quintChanged.add(id);
  }

  // Rules that relied on the Quint of a rule that changed or went: their sentences may no longer be true.
  const baseSpecs = specsOf(root, baseline, specDir);
  for (const spec of baseSpecs) for (const rule of spec.rules) {
    const relied = dependencies(spec, rule, baseSpecs).filter((d) => quintChanged.has(nodeId(d.spec.file, d.rule.key)));
    if (!relied.length) continue;
    const now = after.find((n) => baseId(n) === nodeId(spec.file, rule.key));
    if (!now) continue;
    const names = relied.flatMap((d) => [...d.names]).join(", ");
    const todo = `It relies on ${names}, whose Quint changed or went: check that its sentence is still true of them, and that it still typechecks`;
    const existing = changes.find((c) => c.kind === "rule" && c.spec === now.file && c.key === now.key && c.action !== "deleted");
    if (existing) existing.todo.push(todo);
    else changes.push({ action: "changed", kind: "rule", spec: now.file, key: now.key, what: [`relies on ${names}`], todo: [todo] });
  }

  // Every spec whose text changed is generated again, and every spec that imports one of those.
  const specs = specsOf(root, current, specDir);
  const regenerate: Manifest["regenerate"] = [];
  const edited = Object.keys(current).filter((f) => current[f] !== baseline[f]);
  const visit = (spec: Spec, why: string) => {
    if (regenerate.some((r) => r.spec === spec.file)) return;
    regenerate.push({ spec: spec.file, gen: `gen/${spec.name}.ts`, why });
    for (const s of specs) if (s.imports.includes(spec.name)) visit(s, `imports ${spec.name}`);
  };
  for (const s of specs) if (edited.includes(s.file)) visit(s, "edited");
  const modules = [...new Set(regenerate.map((r) => r.gen.slice(4, -3)).concat(Object.keys(baseline).filter((f) => !(f in current)).map((f) => specName(f, specDir))))];
  const generatedSuffixes = [".ts", ".effect.vibe", ".effect.ts", ".store.ts", ".react.ts", ".conformance.ts"];
  const code = modules.length === 0 ? [] : codeDirs(root).flatMap((dir) => [`${dir}src`, `${dir}test`]).flatMap((dir) => filesUnder(root, dir))
    .filter((f) => {
      if (!/\.(?:[cm]?tsx?|vibe)$/.test(f)) return false;
      const text = fs.readFileSync(path.join(root, f), "utf8");
      return modules.some((m) => generatedSuffixes.some((ext) => text.includes(`gen/${m}${ext}`)));
    });
  let citations: string[] = [];
  try { citations = codeDirs(root).flatMap((dir) => danglingCitations(root, specs, dir)); } catch { /* no code to read */ }
  return { published: new Date().toISOString(), changes, regenerate, code, citations };
}

// --- the prompt ---------------------------------------------------------------------------------

/** The sync request for an agent, at most `limit` characters; the whole manifest is in `.studio/manifest.json`. @throws {never} */
export function promptFor(m: Manifest | undefined, { check }: { check: string }, limit = Infinity): string {
  const cap = Number.isNaN(limit) ? 0 : Math.max(0, Math.floor(limit));
  const head = [
    "Sync the specs, as AGENTS.md says: story to rules, rule to Quint, changed Quint to prose, counterexample to rule.",
    m ? "I published these changes from Vibestack Studio; the full manifest, with what each asks of you, is in .studio/manifest.json." : "",
    `Run \`${check}\` until the only failures left are obligations you could not prove and the review items that wait on them or on a sign-off, then stop, read out each new or changed story, rule, contract, or unproved obligation with an explanation, and prompt the user to accept to finish. Do not run accept, and do not edit .studio/.`,
  ].filter(Boolean).join("\n");
  const lines = !m ? [] : [
    ...m.changes.map((c) => `${SIGN[c.action]} ${c.kind} ${c.kind === "spec" ? c.key : `${c.spec}: ${c.key}`}${c.what.length ? ` (${c.what.join("; ")})` : ""}`),
    ...(m.regenerate.length ? [`Regenerate: ${m.regenerate.map((r) => r.gen).join(", ")}`] : []),
    ...(m.code.length ? [`Check against the new contract: ${m.code.join(", ")}`] : []),
    ...(m.citations.length ? [`Citations to update: ${m.citations.join("; ")}`] : []),
  ];
  let text = lines.length ? `${head}\n\n${lines.join("\n")}` : head;
  if (text.length <= cap) return text;
  const more = (n: number) => `\n… and ${n} more in .studio/manifest.json`;
  for (let n = lines.length - 1; n >= 0; n--) {
    text = `${head}\n\n${lines.slice(0, n).join("\n")}${more(lines.length - n)}`;
    if (text.length <= cap) return text;
  }
  let cut = head.slice(0, cap);
  while (cut.length > 0) {
    const last = cut.charCodeAt(cut.length - 1);
    const next = head[cut.length] ?? "";
    if ((last >= 0xd800 && last <= 0xdbff) || cut.endsWith("\u200d") || /[\p{M}\u200d\ufe0f]/u.test(next)) cut = cut.slice(0, -1);
    else break;
  }
  return cut;
}
