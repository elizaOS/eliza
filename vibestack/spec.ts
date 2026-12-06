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
const DEVICE_USAGE = "usage: vibestack device [<dir>] [--capacitor] [--ios|--android] [--target <id>] [--port <n>] [--host <h>] [--allow-exposure] [--json]";

interface ParsedDeviceArgs {
  readonly help: boolean;
  readonly json: boolean;
  readonly mode?: "capacitor" | "tauri" | "uniffi";
  readonly platform?: "ios" | "android";
  readonly target?: string;
  readonly port?: number;
  readonly host?: string;
  readonly url?: string;
  readonly appDir?: string;
  readonly allowExposure: boolean;
  readonly error?: string;
}

function parseDeviceArgs(argv: readonly string[]): ParsedDeviceArgs {
  const help = argv.includes("-h") || argv.includes("--help");
  const json = argv.includes("--json");
  let allowExposure = false;
  let mode: "capacitor" | "tauri" | "uniffi" | undefined;
  let platform: "ios" | "android" | undefined;
  let target: string | undefined;
  let port: number | undefined;
  let host: string | undefined;
  let url: string | undefined;
  let appDir: string | undefined;

  if (help) return { help, json, allowExposure };
  const fail = (error: string): ParsedDeviceArgs => ({ help, json, allowExposure, error });
  const takeValue = (flag: string, inline: string | undefined, next: string | undefined): { value?: string; consumed: boolean; error?: string } => {
    if (inline !== undefined) return inline ? { value: inline, consumed: false } : { consumed: false, error: `${flag} requires a value` };
    if (next === undefined || next.startsWith("-")) return { consumed: false, error: `${flag} requires a value` };
    return { value: next, consumed: true };
  };

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === "--" || raw === "--json") continue;
    if (raw === "--allow-exposure") { allowExposure = true; continue; }
    if (raw === "--capacitor" || raw === "--tauri" || raw === "--uniffi") {
      const nextMode = raw.slice(2) as "capacitor" | "tauri" | "uniffi";
      if (mode && mode !== nextMode) return fail("pass at most one of --capacitor, --tauri, or --uniffi");
      mode = nextMode;
      continue;
    }
    if (raw === "--ios" || raw === "--android") {
      const nextPlatform = raw.slice(2) as "ios" | "android";
      if (platform && platform !== nextPlatform) return fail("pass either --ios or --android, not both");
      platform = nextPlatform;
      continue;
    }
    const eq = raw.indexOf("=");
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    const inline = eq >= 0 ? raw.slice(eq + 1) : undefined;
    if (flag === "--target" || flag === "--port" || flag === "--host" || flag === "--url" || flag === "--app") {
      const taken = takeValue(flag, inline, argv[i + 1]);
      if (taken.error || taken.value === undefined) return fail(taken.error ?? `${flag} requires a value`);
      if (taken.consumed) i++;
      if (flag === "--port") {
        const parsed = Number(taken.value);
        if (!Number.isInteger(parsed) || parsed <= 0 || parsed >= 65536) return fail(`--port takes a port number, not "${taken.value}"`);
        port = parsed;
      } else if (flag === "--target") {
        target = taken.value;
      } else if (flag === "--host") {
        host = taken.value;
      } else if (flag === "--url") {
        url = taken.value;
      } else {
        appDir = taken.value;
      }
      continue;
    }
    if (raw.startsWith("-")) return fail(`unknown option: ${raw}`);
    if (appDir !== undefined) return fail(`unexpected argument: ${raw}`);
    appDir = raw;
  }

  return { help, json, mode, platform, target, port, host, url, appDir, allowExposure };
}

function findLocalCapBin(startDir: string): string | undefined {
  const name = process.platform === "win32" ? "cap.cmd" : "cap";
  let current = path.resolve(startDir);
  for (;;) {
    const candidate = path.join(current, "node_modules", ".bin", name);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

async function runDeviceCommand(argv: readonly string[], cwd: string): Promise<number> {
  const parsed = parseDeviceArgs(argv);
  if (parsed.help) {
    console.log(DEVICE_USAGE);
    return 0;
  }
  const emitError = (code: string, message: string, exitCode: number): number => {
    if (parsed.json) console.log(JSON.stringify({ ok: false, code, message }));
    else console.error(message);
    return exitCode;
  };
  if (parsed.error) return emitError("INVALID_OPTION", parsed.error, 2);

  const appDir = path.resolve(cwd, parsed.appDir ?? ".");
  if (!fs.existsSync(appDir) || !fs.statSync(appDir).isDirectory()) {
    return emitError("INVALID_OPTION", `not an existing project directory: ${appDir}`, 2);
  }

  const native = await import("./device-native.ts");
  const mode = parsed.mode ?? native.detectNativeMode(appDir);
  const hostForUrl = parsed.host ?? "127.0.0.1";
  const bracketedHost = hostForUrl.includes(":") && !hostForUrl.startsWith("[") ? `[${hostForUrl}]` : hostForUrl;
  const serverUrl = mode === "capacitor" ? (parsed.url ?? `http://${bracketedHost}:${String(parsed.port ?? 5173)}`) : parsed.url;
  const capBin = mode === "capacitor" ? (findLocalCapBin(appDir) ?? findLocalCapBin(cwd)) : undefined;

  try {
    const result = await native.runNativeDevice({
      appDir,
      mode,
      ...(parsed.platform ? { platform: parsed.platform } : {}),
      ...(serverUrl ? { serverUrl } : {}),
      ...(parsed.host ? { host: parsed.host } : {}),
      ...(parsed.target ? { target: parsed.target } : {}),
      ...(parsed.port !== undefined ? { ports: [parsed.port] } : {}),
      ...(parsed.allowExposure ? { allowExposure: true } : {}),
      ...(capBin ? { capBin } : {}),
    });
    if (parsed.json) {
      console.log(JSON.stringify({
        ok: true,
        mode: result.mode,
        platform: result.platform,
        appDir: result.plan.appDir,
        ...(result.plan.serverUrl ? { serverUrl: result.plan.serverUrl } : {}),
        ...(result.plan.warning ? { warning: result.plan.warning } : {}),
        steps: result.results.map((r) => ({ label: r.step.label, command: r.step.command, args: r.step.args, exitCode: r.exitCode })),
      }));
    } else {
      if (result.plan.warning) console.warn(result.plan.warning);
      for (const stepResult of result.results) {
        console.log(`✓ ${stepResult.step.label}`);
        if (stepResult.stdout.trim()) console.log(stepResult.stdout.trimEnd());
      }
    }
    return 0;
  } catch (error: unknown) {
    if (error instanceof native.NativeDeviceError) {
      return emitError(error.code, error.message, error.code === "COMMAND_FAILED" ? 1 : 2);
    }
    return emitError("COMMAND_FAILED", error instanceof Error ? error.message : String(error), 1);
  }
}

if (command === "stories" || command === "tokens") {
  process.argv.splice(2, 1);
  await (command === "stories" ? import("./stories/cli.ts") : import("./design/cli.ts"));
} else if (command === "device") {
  if (!needsNode26()) {
    process.exitCode = await runDeviceCommand(rest, process.cwd());
  }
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
} else if (command === "worktrees" && rest[0] === "hook" && rest[1] === "pre-tool") {
  process.exitCode = (await import("./guard.ts")).preToolCommand(process.cwd());
} else if (command === "worktrees" && rest[0] === "hook") {
  try {
    process.exitCode = await (await import("./worktrees.ts")).hookCommand(process.cwd(), rest.slice(1));
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 1;
  }
} else if (command === "remote") {
  try {
    process.exitCode = await (await import("./remote/cli.ts")).main(rest, process.cwd());
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 1;
  }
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
} else if (command === "compare") {
  if (!needsNode26()) {
    try {
      process.exitCode = await (await import("./compare.ts")).runCompareCommand(rest, process.cwd());
    } catch (e) {
      console.error((e as Error).message);
      process.exitCode = 1;
    }
  }
} else if (command === "mutate") {
  if (!needsNode26()) {
    try {
      process.exitCode = await (await import("./mutate.ts")).runMutateCommand(rest, process.cwd());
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
} else if (command === "check" && !rest.includes("--nightly") && !rest.includes("--skip-tests")) {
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
