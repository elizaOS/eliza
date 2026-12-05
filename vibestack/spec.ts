#!/usr/bin/env node
import fs from "node:fs";
import module from "node:module";
import path from "node:path";

if (!process.env.NODE_COMPILE_CACHE) {
  const compiled = module.enableCompileCache?.();
  if (compiled?.directory) process.env.NODE_COMPILE_CACHE ??= compiled.directory;
}
const [command, ...rest] = process.argv.slice(2);
const needsNode26 = () => {
  if (Number(process.versions.node.split(".")[0]) >= 26) return false;
  console.error(`spec needs Node 26 or later; this is Node ${process.versions.node}`);
  process.exitCode = 1;
  return true;
};
const fastDir = (args: string[], allowed: readonly string[]): { root: string; flags: string[] } | undefined => {
  const cleaned = args.slice();
  const sep = cleaned.indexOf("--");
  if (sep >= 0) cleaned.splice(sep, 1);
  const dirs = cleaned.filter((arg) => !allowed.includes(arg));
  if (dirs.length > 1 || (dirs.length === 1 && dirs[0].startsWith("-"))) return undefined;
  let root = process.cwd();
  if (dirs.length === 1) {
    const candidate = path.resolve(root, dirs[0]);
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isDirectory()) return undefined;
    root = candidate;
    cleaned.splice(cleaned.indexOf(dirs[0]), 1);
  }
  return { root, flags: cleaned };
};
if (command === "stories" || command === "tokens") {
  process.argv.splice(2, 1);
  await (command === "stories" ? import("./stories/cli.ts") : import("./design/cli.ts"));
} else if (command === "tasks") {
  if (!needsNode26()) {
    try {
      const code = await (await import("./tasks.ts")).runTasks(process.cwd(), rest);
      process.exitCode = code ?? 1;
    } catch (e) {
      console.error((e as Error).message);
      process.exitCode = 1;
    }
  }
} else if (command === "worktrees" && rest[0] === "hook") {
  try {
    process.exitCode = await (await import("./worktrees.ts")).hookCommand(process.cwd(), rest.slice(1));
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 1;
  }
} else if (command === "remote") {
  process.exitCode = await (await import("./remote/cli.ts")).main(rest, process.cwd());
} else if (command === "emulate") {
  if (!needsNode26()) {
    try {
      process.exitCode = await (await import("./emulate/cli.ts")).runEmulateCommand(rest, process.cwd());
    } catch (e) {
      console.error((e as Error).message);
      process.exitCode = 1;
    }
  }
} else if (command === "qa") {
  if (!needsNode26()) {
    try {
      process.exitCode = await (await import("./qa/cli.ts")).runQaCommand(rest, process.cwd());
    } catch (e) {
      console.error((e as Error).message);
      process.exitCode = 1;
    }
  }
} else if (command === "worktrees" || command === "clean") {
  if (!needsNode26()) {
    try {
      const sep = rest.indexOf("--");
      if (sep >= 0) rest.splice(sep, 1);
      const mod = await import("./worktrees.ts");
      process.exitCode = await (command === "worktrees" ? mod.worktreesCommand : mod.cleanCommand)(process.cwd(), rest);
    } catch (e) {
      console.error((e as Error).message);
      process.exitCode = 1;
    }
  }
} else if (command === "link" && rest.length <= 1 && !rest[0]?.startsWith("-")) {
  if (!needsNode26()) {
    try {
      const { linkAgents } = await import("./upgrade.ts");
      const target = rest[0] ? (await import("./util.ts")).projectRoot(rest[0]) : process.cwd();
      const linked = linkAgents(target, (message) => console.warn(`note: ${message}`));
      console.log(linked.length ? `linked: ${linked.join(", ")}` : "links are already up to date");
    } catch (e) {
      console.error((e as Error).message);
      process.exitCode = 1;
    }
  }
} else if (command === "gen" && !rest.includes("--owner") && !rest.includes("--install")) {
  if (!needsNode26()) {
    const parsed = fastDir(rest, ["--if-valid"]);
    const hit = parsed && parsed.flags.length <= 1 && (await import("./gen-fast.ts")).tryFastGen(parsed.root);
    if (!hit) await (await import("./pipeline.ts")).main();
  }
} else if (command === "check" && !rest.includes("--nightly")) {
  if (!needsNode26()) {
    const started = performance.now();
    const parsed = fastDir(rest, ["--json", "--timings", "--frozen"]);
    const fast = parsed ? await import("./gen-fast.ts") : undefined;
    const hit = parsed && fast?.tryFastCheck(parsed.root);
    if (hit && fast) {
      const json = parsed.flags.includes("--json");
      const timings = parsed.flags.includes("--timings");
      for (const r of hit.results) console.log(json ? JSON.stringify(r) : fast.showFast(r));
      console.log(json ? JSON.stringify({ ok: true, results: hit.results, next: hit.next, wrote: {} }) : `\nnext: ${hit.next}`);
      if (timings) {
        const summary = `\ntimings:\n  ${"manifest".padEnd(18)}${((performance.now() - started) / 1000).toFixed(2)}s`;
        (json ? console.error : console.log)(summary);
      }
      process.exitCode = 0;
    } else {
      await (await import("./pipeline.ts")).main();
    }
  }
} else {
  await (await import("./pipeline.ts")).main();
}
