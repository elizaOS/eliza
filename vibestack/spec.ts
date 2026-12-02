#!/usr/bin/env node
import module from "node:module";

const compiled = module.enableCompileCache?.();
if (compiled?.directory) process.env.NODE_COMPILE_CACHE ??= compiled.directory;
const [command, ...rest] = process.argv.slice(2);
const needsNode26 = () => {
  if (Number(process.versions.node.split(".")[0]) >= 26) return false;
  console.error(`spec needs Node 26 or later; this is Node ${process.versions.node}`);
  process.exitCode = 1;
  return true;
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
      const { linkProjectAgents } = await import("./skill-links.ts");
      const target = rest[0] ? (await import("./util.ts")).projectRoot(rest[0]) : process.cwd();
      const linked = linkProjectAgents(target, (message) => console.warn(`note: ${message}`));
      console.log(linked.length ? `linked: ${linked.join(", ")}` : "links are already up to date");
    } catch (e) {
      console.error((e as Error).message);
      process.exitCode = 1;
    }
  }
} else {
  await (await import("./pipeline.ts")).main();
}
