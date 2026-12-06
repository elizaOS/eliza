import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Single-quote a word for POSIX shells when it contains anything outside safe filename/flag characters. */
export const shellQuote = (word: string): string => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`);

export const SKILL_ROOT = ".agents/skills";

/** A Vibestack command as every hint names it: through pnpm, since a project's `vibestack` is a dependency's bin and not on PATH. */
export function vibestackCommand(args: string): string {
  return `pnpm exec vibestack ${args}`;
}

/** Where `vibestack worktrees add` puts a worktree, under the main worktree's root. */
export const WORKTREE_DIR = ".worktrees";
/** The worktree registry, at the main worktree's root and ignored by git. */
export const REGISTRY = ".worktrees.json";
export const TOOL_IGNORE_DIRS = ["gen", ".spec-cache", ".studio", "dist", ".vibe", ".cache", ".turbo", ".alchemy", ".wrangler", WORKTREE_DIR] as const;
export const GENERATED_AGENT_DIRECTORIES = [".claude", ".codex", ".cursor", ".droid", ".factory", ".gemini", ".grok", ".grokbot", ".muse", ".t3"];
/** Where agents keep worktrees inside the repository, under the main worktree's root. */
export const IN_REPO_WORKTREES = { claude: ".claude/worktrees", muse: ".muse/worktrees" } as const;
/** What git ignores of the agents' directories: the links `link` makes, and the worktrees an agent keeps in the repository. */
export const GENERATED_AGENT_IGNORES = ["/.claude/", "/CLAUDE.md", ...GENERATED_AGENT_DIRECTORIES.filter((agent) => agent !== ".claude").map((agent) => `/${agent}/skills`), `/${IN_REPO_WORKTREES.muse}/`];

export interface PackageAssets {
  pkgRoot: string;
  version: string;
  agentsMd: string;
  specMd: string;
  claudeSettings: string;
  /** The starter template's pnpm-workspace.yaml, whose overrides a workspace root an upgrade repairs gains. */
  templateWorkspace: string;
  skillsDirs: string[];
  packageJson: Record<string, unknown>;
}

/** Locate bundled Vibestack assets, checking `assets/` in the package first and falling back to the monorepo root in dev. */
export function resolvePackageAssets(basePkgDir = path.resolve(import.meta.dirname, "..")): PackageAssets {
  const pkgRoot = fs.existsSync(path.join(basePkgDir, "package.json")) ? basePkgDir : path.resolve(import.meta.dirname, "..");
  const assetsDir = path.join(pkgRoot, "assets");
  const hasAssets = fs.existsSync(assetsDir);
  const repoRoot = !hasAssets && path.basename(path.dirname(pkgRoot)) === "packages" ? path.resolve(pkgRoot, "../..") : undefined;
  const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8")) as Record<string, unknown>;

  const pickFile = (inAssets: string, inRepo: string) => {
    const inAssetsPath = path.join(assetsDir, inAssets);
    if (fs.existsSync(inAssetsPath)) return inAssetsPath;
    const inPkgPath = path.join(pkgRoot, inRepo);
    if (fs.existsSync(inPkgPath)) return inPkgPath;
    return repoRoot ? path.join(repoRoot, inRepo) : inAssetsPath;
  };

  const assetSkills = path.join(assetsDir, "skills");
  const pkgSkills = path.join(pkgRoot, SKILL_ROOT);
  const repoSkills = repoRoot ? path.join(repoRoot, SKILL_ROOT) : undefined;
  const skillsDirs: string[] = [];
  if (hasAssets) {
    if (fs.existsSync(assetSkills)) skillsDirs.push(assetSkills);
  } else {
    if (repoSkills && fs.existsSync(repoSkills) && repoRoot !== pkgRoot) skillsDirs.push(repoSkills);
    if (fs.existsSync(pkgSkills)) skillsDirs.push(pkgSkills);
  }

  return {
    pkgRoot,
    version: typeof pkgJson.version === "string" ? pkgJson.version : "0.0.0",
    agentsMd: pickFile("AGENTS.md", "AGENTS.md"),
    specMd: pickFile("SPEC.md", "SPEC.md"),
    claudeSettings: pickFile("claude-settings.json", ".agents/claude-settings.json"),
    templateWorkspace: pickFile("pnpm-workspace.yaml", "vibestack/template/pnpm-workspace.yaml"),
    skillsDirs,
    packageJson: pkgJson,
  };
}

function availableDirectory(directory: string, warn: (message: string) => void): boolean {
  const entry = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!entry || entry.isDirectory()) return true;
  warn(`Preserved ${directory}. Expected a project directory.`);
  return false;
}

function pointsTo(destination: string, source: string): boolean {
  return fs.lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink() === true
    && path.resolve(path.dirname(destination), fs.readlinkSync(destination)) === source;
}

/**
 * Fast, postinstall-safe symlink refresher (`vibestack link`).
 * Creates/updates only gitignored local links for AI coding agents and CLAUDE.md.
 * Never mutates package.json, .gitignore, or any tracked project file.
 */
export function linkProjectAgents(project: string, warn: (message: string) => void = () => {}): string[] {
  const canonical = path.join(project, SKILL_ROOT);
  const linked: string[] = [];
  const record = (file: string) => linked.push(path.relative(project, file).split(path.sep).join("/"));

  function ensureLink(source: string, destination: string, type: "dir" | "file") {
    if (pointsTo(destination, source)) return;
    if (source === canonical && pointsTo(destination, path.join(project, ".claude/skills"))) fs.unlinkSync(destination);
    if (!fs.lstatSync(destination, { throwIfNoEntry: false })) {
      const parent = path.dirname(destination);
      fs.mkdirSync(parent, { recursive: true });
      try {
        fs.symlinkSync(path.relative(parent, source), destination, type);
        record(destination);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
        if (!pointsTo(destination, source)) warn(`Preserved ${destination}. Expected a link to ${source}.`);
      }
    } else warn(`Preserved ${destination}. Expected a link to ${source}.`);
  }

  if (fs.lstatSync(canonical, { throwIfNoEntry: false })?.isDirectory()) {
    const skills = fs.readdirSync(canonical, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")
        && fs.statSync(path.join(canonical, entry.name, "SKILL.md"), { throwIfNoEntry: false })?.isFile())
      .map((entry) => entry.name).sort();
    const settingsPath = path.join(project, ".agents/claude-settings.json");
    for (const agent of GENERATED_AGENT_DIRECTORIES) {
      const parent = path.join(project, agent);
      if (!availableDirectory(parent, warn)) continue;
      const destination = path.join(parent, "skills");
      if (fs.lstatSync(destination, { throwIfNoEntry: false })?.isDirectory()) {
        for (const entry of fs.readdirSync(destination, { withFileTypes: true })) {
          const link = path.join(destination, entry.name);
          const target = entry.isSymbolicLink() ? path.resolve(destination, fs.readlinkSync(link)) : undefined;
          if (target && path.dirname(target) === canonical && !fs.existsSync(target)) fs.unlinkSync(link);
        }
        for (const name of skills) ensureLink(path.join(canonical, name), path.join(destination, name), "dir");
      } else ensureLink(canonical, destination, "dir");
      if (agent === ".claude" && fs.existsSync(settingsPath)) ensureLink(settingsPath, path.join(parent, "settings.json"), "file");
    }
  }

  const agentsFile = path.join(project, "AGENTS.md");
  const claudeFile = path.join(project, "CLAUDE.md");
  if (fs.existsSync(agentsFile)) {
    const existing = fs.lstatSync(claudeFile, { throwIfNoEntry: false });
    if (!existing) {
      try {
        fs.symlinkSync("AGENTS.md", claudeFile, "file");
        linked.push("CLAUDE.md");
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
        if (!pointsTo(claudeFile, agentsFile)) warn(`Preserved ${claudeFile}. Expected a link to AGENTS.md.`);
      }
    } else if (existing.isSymbolicLink() && !pointsTo(claudeFile, agentsFile)) {
      warn(`Preserved ${claudeFile}. Expected a link to AGENTS.md.`);
    }
  }

  linked.push(...linkWorktreeHook(project));
  return linked;
}

/** The Claude Code settings a project gets: the bundled permissions, less the rules for Vibestack's own directories, and the worktree hook. */
export function projectClaudeSettings(assets: PackageAssets): string {
  const { permissions, hooks } = JSON.parse(fs.readFileSync(assets.claudeSettings, "utf8")) as { permissions: { deny: string[]; ask: string[] }; hooks?: unknown };
  const deny = permissions.deny.filter((rule) => !/\/(?:vibestack|packages\/studio|template|examples)\//.test(rule));
  return JSON.stringify({ permissions: { ...permissions, deny }, ...(hooks ? { hooks } : {}) }, null, 2) + "\n";
}

/** The line in the git hook that marks it as Vibestack's. */
const HOOK_MARKER = "vibestack-worktrees-hook";
/** This clone's Vibestack command, in its git common directory: the Node and the Vibestack entry that `link` found, baked in. */
const LAUNCHER = "vibestack-hook";
/** The copy of a `post-checkout` that pre-commit's own hook runs, where it moves a hook it finds, and the line every hook pre-commit writes carries. */
const PRE_COMMIT_COPY = "post-checkout.legacy";
const PRE_COMMIT_SIGN = "generated by pre-commit";
/** The config hook git 2.54 and later runs beside any hook script. */
const CONFIG_HOOK = "hook.vibestack-worktrees";
/** The per-clone setting that `vibestack worktrees hook uninstall` sets so that `link`, `init` and `upgrade` install no hook again. */
const OPT_OUT = "vibestack.worktreeHook";

const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** A shell line that runs the clone's launcher where there is one and never fails, so it is safe in any hook of any clone. */
const throughLauncher = (args: string) =>
  `f="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)/${LAUNCHER}"; [ -x "$f" ] && "$f" ${args} || true`;

/** What git runs after a checkout: the hook script's one line, the config hook's command, to which git appends `"$@"`, and the line for another tool's hook. */
const POST_CHECKOUT_LINE = throughLauncher(`worktrees hook post-checkout "$@"`);
/** Vibestack's lines in a hook script: the marker, then the line git runs. */
const OUR_LINES = [`# ${HOOK_MARKER}`, POST_CHECKOUT_LINE];
const POST_CHECKOUT = `#!/bin/sh\n${OUR_LINES.join("\n")}\n`;

const sessionStartCommand = (host: AgentHost) => throughLauncher(`worktrees hook session-start --host ${host}`);
/** The guard every tool call passes first (guard.ts): it refuses edits to what the tools own and new Markdown documents, and asks before `accept unproved`. */
const PRE_TOOL_COMMAND = throughLauncher("worktrees hook pre-tool");
/** The tools whose calls the guard sees, in Claude Code's and Factory Droid's names. */
const GUARDED_TOOLS = "Edit|Write|MultiEdit|NotebookEdit|Create|Bash|Execute";

/**
 * The launcher: any `vibestack` command through this clone's Node and Vibestack. A hook's call does nothing where that
 * Vibestack or any Node is gone. A `post-checkout` that made no worktree ends in the shell, and one that did runs
 * silently and never fails git.
 */
const launcherText = (entry: string) => `#!/bin/sh
node=${quote(process.execPath)}
[ -x "$node" ] || node=node
entry=${quote(entry)}
if [ "$1 $2" = "worktrees hook" ] && [ "$3" != uninstall ]; then
  [ -f "$entry" ] && command -v "$node" >/dev/null 2>&1 || exit 0
  if [ "$3" = post-checkout ]; then
    case "$4" in *[!0]*) exit 0 ;; esac
    [ "$6" = 1 ] || exit 0
    [ -t 2 ] && tty=--tty || tty=
    "$node" "$entry" "$@" $tty </dev/null >/dev/null 2>&1
    exit 0
  fi
fi
exec "$node" "$entry" "$@"
`;

const commandHook = (command: string) => ({ hooks: [{ type: "command", command, timeout: 30 }] });

/**
 * Each agent host that runs a SessionStart hook from the project: the file it reads, the object that holds the events
 * (none for the file's top level), the event that holds the hook list, and one entry.
 */
const AGENT_HOOKS = {
  claude: { file: ".agents/claude-settings.json", group: "hooks", event: "SessionStart", entry: commandHook, guarded: true },
  codex: { file: ".codex/hooks.json", group: "hooks", event: "SessionStart", entry: commandHook, guarded: false },
  antigravity: { file: ".agents/hooks.json", group: "vibestack-worktrees", event: "SessionStart", entry: (command: string) => ({ type: "command", command }), guarded: false },
  cursor: { file: ".cursor/hooks.json", group: "hooks", event: "sessionStart", entry: (command: string) => ({ command }), guarded: false },
  gemini: { file: ".gemini/settings.json", group: "hooks", event: "SessionStart", entry: (command: string) => ({ hooks: [{ type: "command", command, timeout: 30_000 }] }), guarded: false },
  droid: { file: ".factory/hooks.json", group: undefined, event: "SessionStart", entry: commandHook, guarded: true },
} as const;
const preToolHook = () => ({ matcher: GUARDED_TOOLS, hooks: [{ type: "command", command: PRE_TOOL_COMMAND, timeout: 10 }] });
export type AgentHost = keyof typeof AGENT_HOOKS;
export const AGENT_HOSTS = Object.keys(AGENT_HOOKS) as AgentHost[];

const isObject = isRecord;

const readText = (file: string) => { try { return fs.readFileSync(file, "utf8"); } catch { return undefined; } };

function git(cwd: string, args: string[]): string | undefined {
  try { return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return undefined; }
}

const optedOut = (project: string) => git(project, ["config", "--local", "--type=bool", "--get", OPT_OUT]) === "false";

const isOurHook = (hook: unknown) => isObject(hook) && typeof hook.command === "string" && hook.command.includes(LAUNCHER);

/**
 * Vibestack's command in a host's hook list made current in place, or with `fresh` undefined taken out, touching no other
 * command: a group that held only Vibestack's goes with it, and the command is appended when the list lacks it.
 */
function placeOurHook(items: unknown[], fresh: Record<string, unknown> | undefined): unknown[] {
  let placed = !fresh;
  const once = (hook: unknown) => placed ? [] : (placed = true, [hook]);
  const inner = fresh && Array.isArray(fresh.hooks) ? fresh.hooks[0] as unknown : fresh;
  const kept = items.flatMap((item) => {
    if (isOurHook(item)) return once(fresh);
    if (!isObject(item) || !Array.isArray(item.hooks) || !item.hooks.some(isOurHook)) return [item];
    const hooks = item.hooks.flatMap((hook) => isOurHook(hook) ? once(inner) : [hook]);
    return hooks.length ? [{ ...item, ...(fresh && "matcher" in fresh ? { matcher: fresh.matcher } : {}), hooks }] : [];
  });
  return placed ? kept : [...kept, fresh];
}

/** Put Vibestack's SessionStart entry, and where the host can refuse a tool call its PreToolUse guard, in each agent's hook file, or with `remove` take them out; the files changed. */
function editAgentHooks(project: string, warn: (message: string) => void, remove: boolean): string[] {
  const changed: string[] = [];
  for (const host of AGENT_HOSTS) {
    const { file, group, event, entry } = AGENT_HOOKS[host];
    const where = path.join(project, file);
    const text = readText(where);
    if (text === undefined && remove) continue;
    let json: unknown;
    try { json = text === undefined ? (host === "cursor" ? { version: 1 } : {}) : JSON.parse(text); } catch { json = undefined; }
    const holder = !isObject(json) ? undefined : group === undefined ? json : json[group] ?? {};
    if (!isObject(json) || !isObject(holder) || !(holder[event] === undefined || Array.isArray(holder[event]))) {
      warn(`Preserved ${file}. Expected a JSON object with a list at ${group === undefined ? "" : `${group}.`}${event}, so its worktree hook is not set.`);
      continue;
    }
    const before = JSON.stringify(json);
    const events: [string, Record<string, unknown>][] = [[event, entry(sessionStartCommand(host))]];
    if (AGENT_HOOKS[host].guarded) events.push(["PreToolUse", preToolHook()]);
    if (events.some(([name]) => !(holder[name] === undefined || Array.isArray(holder[name])))) {
      warn(`Preserved ${file}. Expected a list at each of ${events.map(([name]) => name).join(", ")}, so its hooks are not set.`);
      continue;
    }
    for (const [name, fresh] of events) {
      const kept = placeOurHook((holder[name] ?? []) as unknown[], remove ? undefined : fresh);
      if (kept.length) holder[name] = kept;
      else delete holder[name];
    }
    if (group !== undefined && Object.keys(holder).length) json[group] = holder;
    else if (group !== undefined) delete json[group];
    if (text !== undefined && JSON.stringify(json) === before) continue;
    if (Object.keys(json).every((key) => key === "version")) fs.rmSync(where);
    else {
      fs.mkdirSync(path.dirname(where), { recursive: true });
      fs.writeFileSync(where, JSON.stringify(json, null, 2) + "\n");
    }
    changed.push(file);
  }
  return changed;
}

/**
 * Give each agent that reads hooks from the project the SessionStart hook that records its session and asks for a
 * worktree's purpose; nothing in a clone that opted out.
 */
export const linkAgentHooks = (project: string, warn: (message: string) => void) => optedOut(project) ? [] : editAgentHooks(project, warn, false);

/** Where this clone keeps the worktree hook: its git common directory, the hooks directory git runs, and whether that is inside the git directory. */
function hookPlace(project: string) {
  const [gitDir, common, hooks] = git(project, ["rev-parse", "--path-format=absolute", "--absolute-git-dir", "--git-common-dir", "--git-path", "hooks"])?.split("\n") ?? [];
  if (!hooks) return undefined;
  const relative = path.relative(common, hooks);
  return { inMain: gitDir === common, common, hooks, inside: !relative.startsWith("..") && !path.isAbsolute(relative), launcher: path.join(common, LAUNCHER) };
}
type HookPlace = NonNullable<ReturnType<typeof hookPlace>>;

/** The command that records a worktree's purpose through the clone's launcher, from its git common directory: it runs with nothing installed in the worktree. */
export const noteCommand = (common: string, worktree: string) => `${quote(path.join(common, LAUNCHER))} worktrees note ${quote(worktree)} "<purpose>"`;

const configHook = (project: string) => git(project, ["config", "--local", "--get", `${CONFIG_HOOK}.command`]);

/** Whether this git runs hooks defined in config, which came in git 2.54. */
function configHooks(project: string): boolean {
  const [major = 0, minor = 0] = (/(\d+)\.(\d+)/.exec(git(project, ["version"]) ?? "") ?? []).slice(1).map(Number);
  return major > 2 || (major === 2 && minor >= 54);
}

function writeExecutable(file: string, text: string): boolean {
  const current = readText(file);
  const mode = current === text ? fs.statSync(file, { throwIfNoEntry: false })?.mode : undefined;
  if (current === text && mode !== undefined && (mode & 0o111) !== 0) return false;
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, text, { mode: 0o755 });
    fs.chmodSync(tmp, 0o755);
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
  return true;
}

/** The Vibestack entry the clone's launcher runs, when that file is there. */
function launcherEntry(launcher: string): string | undefined {
  const quoted = /^entry=('(?:[^']|'\\'')*')$/m.exec(readText(launcher) ?? "")?.[1];
  const entry = quoted?.slice(1, -1).replaceAll("'\\''", "'");
  return entry && fs.existsSync(entry) ? entry : undefined;
}

/** The command-line entry of the Vibestack package this module is part of, or nothing when another program bundled the module. */
function ownEntry(): string | undefined {
  const entry = path.join(import.meta.dirname, `spec${path.extname(import.meta.filename)}`);
  const manifest = readText(path.join(import.meta.dirname, "../package.json"));
  return fs.existsSync(entry) && manifest !== undefined && (JSON.parse(manifest) as { name?: unknown }).name === "vibestack" ? entry : undefined;
}

/** Whether the Vibestack at `entry` has the worktree hook: a `post-checkout` told of no checkout does nothing there, and fails in a Vibestack from before the hook, or one built before it. */
const runsHook = (entry: string) => spawnSync(process.execPath, [entry, "worktrees", "hook", "post-checkout"], { stdio: "ignore", timeout: 60_000 }).status === 0;

/**
 * The launcher's text, always for a Vibestack that is there and has the hook: the `vibestack` the main worktree has
 * installed, which outlives any linked worktree; else this package, from the main worktree or when the launcher runs
 * nothing; else nothing, which keeps a working launcher. The installed one is run to see, only when the launcher does
 * not name it already.
 */
function wantedLauncher(place: HookPlace): string | undefined {
  const installed = path.join(path.dirname(place.common), "node_modules/vibestack/dist/spec.js");
  if (path.basename(place.common) === ".git" && fs.existsSync(installed)) {
    const text = launcherText(installed);
    if (readText(place.launcher) === text || runsHook(installed)) return text;
  }
  const own = place.inMain || !launcherEntry(place.launcher) ? ownEntry() : undefined;
  return own && launcherText(own);
}

const marked = (file: string) => readText(file)?.includes(HOOK_MARKER) === true;

/**
 * A marked hook script with Vibestack's lines, the marker and each one that runs the launcher, replaced by `ours`.
 * Every other line is the user's and stays; nothing when all that is left is a shebang.
 */
function withOurLines(text: string, ours: string[]): string | undefined {
  const lines = text.split("\n").flatMap((line) => line.includes(LAUNCHER) ? [] : line.includes(HOOK_MARKER) ? ours : [line]);
  return lines.every((line) => line.trim() === "" || line.startsWith("#!")) ? undefined : lines.join("\n");
}

/** What the hook script at `file` should hold: Vibestack's lines made current, beside any lines the user added. */
const scriptText = (file: string) => withOurLines(readText(file) ?? POST_CHECKOUT, OUR_LINES) ?? POST_CHECKOUT;

/** The `post-checkout` git runs from a hooks directory inside the git directory, then the copy of one that pre-commit's hook runs. */
const scripts = (place: HookPlace) => place.inside ? ["post-checkout", PRE_COMMIT_COPY].map((name) => path.join(place.hooks, name)) : [];

/**
 * The hook script that holds Vibestack's lines: git's own where there is none or it is marked, else pre-commit's copy
 * when that is marked and the hook in front is pre-commit's, which runs it. Another tool's hook, a copy no hook runs, or
 * a hook in a `core.hooksPath` outside the git directory, never is.
 */
function ownScript(place: HookPlace): string | undefined {
  const [hook, copy] = scripts(place);
  if (!hook) return undefined;
  if (!fs.lstatSync(hook, { throwIfNoEntry: false }) || marked(hook)) return hook;
  return readText(hook)?.includes(PRE_COMMIT_SIGN) && marked(copy) ? copy : undefined;
}

/** The `post-checkout` a person edits where the script is not Vibestack's to write: husky keeps its own beside the `_` directory git runs. */
const theirScript = (place: HookPlace) => path.join(place.hooks, path.basename(place.hooks) === "_" ? ".." : "", "post-checkout");

/** Take Vibestack's lines out of each marked script, and the script away when they were all it held; the names changed. */
function removeScripts(place: HookPlace): string[] {
  const ours = scripts(place).filter(marked);
  for (const file of ours) {
    const rest = withOurLines(fs.readFileSync(file, "utf8"), []);
    if (rest === undefined) fs.rmSync(file);
    else fs.writeFileSync(file, rest);
  }
  return ours.map((file) => path.basename(file));
}

/**
 * Install the git `post-checkout` hook that records each `git worktree add` in the registry, whichever agent or person runs
 * it: the launcher, then on git 2.54 or later a config hook, which runs beside any hook script, and on older git the hook
 * script, only where none is or in place of the lines of an older copy of Vibestack's own. Another tool's hook is never
 * moved or changed, nor a line the user added to Vibestack's. Idempotent; nothing outside a git repository or in a clone
 * that opted out.
 */
function linkWorktreeHook(project: string): string[] {
  const place = hookPlace(project);
  if (!place || optedOut(project)) return [];
  const changed: string[] = [];
  const launcher = wantedLauncher(place);
  if (launcher && writeExecutable(place.launcher, launcher)) changed.push(`${LAUNCHER} (worktree hook launcher)`);
  if (configHooks(project)) {
    if (configHook(project) !== POST_CHECKOUT_LINE) {
      git(project, ["config", "--local", `${CONFIG_HOOK}.event`, "post-checkout"]);
      git(project, ["config", "--local", `${CONFIG_HOOK}.command`, POST_CHECKOUT_LINE]);
      changed.push(`${CONFIG_HOOK} (worktree hook)`);
    }
    return [...changed, ...removeScripts(place).map((name) => `${name} (removed: the config hook runs in its place)`)];
  }
  const script = ownScript(place);
  if (script) {
    fs.mkdirSync(place.hooks, { recursive: true });
    if (writeExecutable(script, scriptText(script))) changed.push(`${path.basename(script)} (worktree hook)`);
  }
  return changed;
}

/** Whether git runs the worktree hook in this clone, and if not, what installs it; nothing outside a git repository. */
export function worktreeHookStatus(project: string): { ok: boolean; detail: string } | undefined {
  const place = hookPlace(project);
  if (!place) return undefined;
  if (optedOut(project)) return { ok: true, detail: `off (${OPT_OUT}=false): \`git config --local --unset ${OPT_OUT}\` and \`${vibestackCommand("link")}\` turn it on` };
  const registered = { ok: true, detail: "each `git worktree add` is registered" };
  const absent = { ok: false, detail: `not installed: run \`${vibestackCommand("link")}\`` };
  if (!fs.existsSync(place.launcher)) return absent;
  const entry = launcherEntry(place.launcher);
  if (!entry) return { ok: false, detail: `${place.launcher} runs a Vibestack that is not there: run \`${vibestackCommand("link")}\`` };
  const self = ownEntry();
  if (entry !== self && !runsHook(entry)) return { ok: false, detail: `${place.launcher} runs a Vibestack without the worktree hook: upgrade or rebuild it in the main worktree and run \`${vibestackCommand("link")}\`` };
  if (configHooks(project)) return configHook(project) === POST_CHECKOUT_LINE ? registered : absent;
  const script = ownScript(place);
  if (script) return readText(script) === scriptText(script) ? registered : absent;
  const theirs = theirScript(place);
  if (readText(theirs)?.includes(LAUNCHER)) return registered;
  return {
    ok: false,
    detail: `${place.inside ? `${theirs} is another tool's` : `core.hooksPath is ${place.hooks}`} and git before 2.54 runs no hook beside it: upgrade git and run \`${vibestackCommand("link")}\`, or add \`${POST_CHECKOUT_LINE}\` to ${place.inside ? "it" : theirs}`,
  };
}

/** Remove the worktree hook from this clone and record that `link` installs it no more, then take Vibestack's SessionStart entries out of the project's agent hook files. */
export function unlinkWorktreeHook(project: string, warn: (message: string) => void): string[] {
  const place = hookPlace(project);
  const removed: string[] = [];
  if (place) {
    removed.push(...removeScripts(place).map((name) => `${name} (worktree hook)`));
    if (configHook(project) !== undefined) {
      git(project, ["config", "--local", "--remove-section", CONFIG_HOOK]);
      removed.push(CONFIG_HOOK);
    }
    if (fs.existsSync(place.launcher)) {
      fs.rmSync(place.launcher);
      removed.push(LAUNCHER);
    }
    if (!optedOut(project)) {
      git(project, ["config", "--local", OPT_OUT, "false"]);
      removed.push(`${OPT_OUT}=false (link installs it no more)`);
    }
  }
  return [...removed, ...editAgentHooks(project, warn, true)];
}

export function setupProjectAgents(project: string, warn: (message: string) => void): string[] {
  const assets = resolvePackageAssets();
  const canonical = path.join(project, SKILL_ROOT);
  const added: string[] = [];
  const record = (file: string) => added.push(path.relative(project, file).split(path.sep).join("/"));

  function migrate(source: string, destination: string) {
    if (pointsTo(source, destination) && fs.existsSync(destination)) return;
    if (fs.lstatSync(source).isSymbolicLink()) {
      warn(`Preserved ${source}. Expected skill content, not a redirected path.`);
      return;
    }
    if (pointsTo(destination, source)) fs.unlinkSync(destination);
    const existing = fs.lstatSync(destination, { throwIfNoEntry: false });
    if (!existing) {
      fs.renameSync(source, destination);
      record(destination);
    } else {
      const entry = fs.lstatSync(source);
      if (entry.isDirectory() && existing.isDirectory()) {
        for (const name of fs.readdirSync(source)) migrate(path.join(source, name), path.join(destination, name));
        if (!fs.readdirSync(source).length) fs.rmdirSync(source);
      } else if (entry.isFile() && existing.isFile() && fs.readFileSync(source).equals(fs.readFileSync(destination))) fs.unlinkSync(source);
      else warn(`Preserved ${source} and ${destination}. Conflicting skill content.`);
    }
  }

  function addSkillsFrom(sourceBase: string, rel = "") {
    const source = rel ? path.join(sourceBase, rel) : sourceBase;
    const destination = rel ? path.join(canonical, rel) : canonical;
    if (source === destination || !fs.existsSync(source)) return;
    const existing = fs.lstatSync(destination, { throwIfNoEntry: false });
    if (existing && !existing.isDirectory()) return;
    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
      if (entry.name === ".DS_Store") continue;
      const nextRel = rel ? path.join(rel, entry.name) : entry.name;
      if (entry.isDirectory()) addSkillsFrom(sourceBase, nextRel);
      else if (entry.isFile() && !fs.lstatSync(path.join(canonical, nextRel), { throwIfNoEntry: false })) {
        fs.mkdirSync(destination, { recursive: true });
        fs.copyFileSync(path.join(source, entry.name), path.join(canonical, nextRel));
        record(path.join(canonical, nextRel));
      }
    }
  }

  const claudeDirectory = path.join(project, ".claude");
  const prevSkills = path.join(claudeDirectory, "skills");
  const hasAgents = availableDirectory(path.dirname(canonical), warn);
  if (hasAgents && pointsTo(canonical, prevSkills) && fs.lstatSync(claudeDirectory, { throwIfNoEntry: false })?.isDirectory()
    && fs.lstatSync(prevSkills, { throwIfNoEntry: false })?.isDirectory()) {
    fs.unlinkSync(canonical);
    fs.renameSync(prevSkills, canonical);
    record(canonical);
  }
  const hasCanonical = hasAgents && availableDirectory(canonical, warn);
  if (hasCanonical) {
    fs.mkdirSync(canonical, { recursive: true });
    if (fs.lstatSync(claudeDirectory, { throwIfNoEntry: false })?.isDirectory() && fs.lstatSync(prevSkills, { throwIfNoEntry: false })?.isDirectory()) {
      for (const name of fs.readdirSync(prevSkills)) migrate(path.join(prevSkills, name), path.join(canonical, name));
      const remaining = fs.readdirSync(prevSkills);
      if (remaining.every((name) => pointsTo(path.join(prevSkills, name), path.join(canonical, name)))) {
        for (const name of remaining) fs.unlinkSync(path.join(prevSkills, name));
        fs.rmdirSync(prevSkills);
      }
    }
    for (const name of fs.readdirSync(canonical)) {
      const destination = path.join(canonical, name);
      const source = path.join(prevSkills, name);
      if (pointsTo(destination, source) && !fs.existsSync(source)) fs.unlinkSync(destination);
    }
    for (const dir of assets.skillsDirs) addSkillsFrom(dir);
    const settings = ".agents/claude-settings.json";
    if (!fs.lstatSync(path.join(project, settings), { throwIfNoEntry: false }) && fs.existsSync(assets.claudeSettings)) {
      fs.writeFileSync(path.join(project, settings), projectClaudeSettings(assets));
      added.push(settings);
    }
    added.push(...linkAgentHooks(project, warn));
  }

  const claude = path.join(project, "CLAUDE.md");
  const entry = fs.lstatSync(claude, { throwIfNoEntry: false });
  const own = entry?.isFile() ? fs.readFileSync(claude, "utf8") : undefined;
  if (fs.existsSync(path.join(project, "AGENTS.md"))) {
    if (own?.trim() === "" || own?.trim() === "@AGENTS.md") {
      fs.unlinkSync(claude);
      fs.symlinkSync("AGENTS.md", claude, "file");
      added.push("CLAUDE.md (symlink to AGENTS.md)");
    } else if (own !== undefined && !/^@AGENTS\.md\s*$/m.test(own)) {
      const eol = own.includes("\r\n") ? "\r\n" : "\n";
      fs.writeFileSync(claude, `${own.trimEnd()}${eol}${eol}@AGENTS.md${eol}`);
      added.push("CLAUDE.md (imports AGENTS.md)");
    }
  }

  added.push(...linkProjectAgents(project, warn));
  return added;
}

if (import.meta.main) {
  const cwd = process.cwd();
  const target = fs.existsSync(path.join(cwd, ".agents/skills")) ? cwd : path.resolve(import.meta.dirname, "..");
  linkProjectAgents(target, (message) => process.stderr.write(`Agent setup: ${message}\n`));
}
