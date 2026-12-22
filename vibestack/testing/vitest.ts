import fs from "node:fs";
import path from "node:path";
import { defineConfig, type ViteUserConfigFnPromise } from "vitest/config";
import type { Reporter } from "vitest/node";
import type { PluginOption } from "vite";
import { SUBDIR_VITEST_CONFIG_NAMES } from "./typescript-evidence.ts";
import { withCheckMemo } from "../installed.ts";
import { escapeRegex } from "../run.ts";
import { manifest, packageFiles, testInputs, testReceipt, testShardReceipt, workspacePackages, writeWhole } from "../util.ts";

export interface Project {
  root: string;
  tests?: string[];
  plugins?: PluginOption[];
}

const GENERATED = ".cache/generated/tests";
const TESTS = ["test/**/*.test.{ts,tsx,vibe}", "generated/stories/stories.test.tsx"];
const BROWSER = ["test/**/*.browser.test.{ts,tsx,vibe}", "generated/stories/stories.browser.test.tsx"];
const CONFIG_NAMES = [...SUBDIR_VITEST_CONFIG_NAMES, ...SUBDIR_VITEST_CONFIG_NAMES.map((name) => name.replace("vitest.", "vite."))];

// eslint-disable-next-line no-control-regex
export function vitestText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function vitestMode(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim().toLowerCase()
}

export function wantsBrowserProject(rawArgv: readonly string[]): boolean {
  const argv = rawArgv.map((arg) => vitestText(arg));
  if (!argv.some((arg) => /vitest/i.test(arg))) return true;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--browser" || arg.startsWith("--browser=") || arg.startsWith("--browser.")) return true;
    if (arg === "--project" || arg === "-p") {
      const value = argv[++i];
      if (value && value !== "node" && value !== "!browser") return true;
    } else if (arg.startsWith("--project=") || arg.startsWith("-p=")) {
      const value = arg.slice(arg.indexOf("=") + 1);
      if (value && value !== "node" && value !== "!browser") return true;
    }
  }
  return false;
}

const CONDITIONS = new Set(["node", "import", "require", "module-sync", "module", "development", "default"]);
/** The files a package's `exports`, or its `main` and `module`, name under the conditions Node and Vite resolve a test's imports by. */
const entries = (route: unknown): string[] => typeof route === "string" ? [route]
  : Object.entries(route ?? {}).flatMap(([key, target]) => Array.isArray(route) || key.startsWith(".") || CONDITIONS.has(key) ? entries(target) : []);
/** Whether every entry of a workspace package, but its static assets, is JavaScript built into its `dist/`. */
const built = (directory: string) => {
  const pkg = manifest(directory);
  const files = entries(pkg.exports ?? [pkg.main ?? "index.js", pkg.module]);
  return files.length > 0 && files.every((file) => /^(?:\.\/)?dist\/.*\.[cm]?js$|\.(?!(?:[cm]?[jt]sx?|vibex?)$)\w+$/.test(file));
};

/**
 * The built JavaScript of each workspace package `root` depends on, for Node to load as it does an installed package's.
 * None of a package that reaches, by the dependencies its built code may import, a workspace package not `built`:
 * Node would load that one's source beside the copy Vite loads for the tests.
 */
const builtDependencies = (root: string) => workspacePackages(root).slice(1)
  .filter(({ directory }) => workspacePackages(directory, undefined, ["peerDependencies", "dependencies", "optionalDependencies"]).every((loaded) => built(loaded.directory)))
  .map(({ directory }) => new RegExp(`^${escapeRegex(directory.split(path.sep).join("/"))}/dist/.*\\.[cm]?js$`));

function usesVibe(root: string): boolean {
  const isVibe = (file: string) => /\.vibex?$/.test(file);
  for (const { directory } of workspacePackages(root)) {
    if (packageFiles(directory, isVibe).length > 0) return true;
    const genDir = path.join(directory, "gen");
    if (fs.existsSync(genDir) && fs.readdirSync(genDir).some(isVibe)) return true;
  }
  return false;
}

export const project = ({ root, tests = TESTS, plugins = [] }: Project): ViteUserConfigFnPromise =>
  defineConfig(async ({ mode }) => {
    const browser = wantsBrowserProject(process.argv) && fs.globSync(BROWSER, { cwd: root }).length > 0;
    // Normalisation is for argv/mode classification only; root is a real
    // path and reaches the receipt byte-for-byte.
    const selected = vitestMode(mode) === "nightly" ? "nightly" : "normal", defaultReceipt = testReceipt(root, selected);
    let activeReceipt = defaultReceipt;
    let activeShard: { index: number; count: number } | undefined;
    let fingerprint: string | undefined, complete = false;
    let vitestCtx: { filenamePattern?: readonly string[] } | undefined;
    const scheduled = new Set<string>();
    const underSpecCheck = (() => {
      const checked = process.env.SPEC_TESTS;
      if (!checked) return false;
      try {
        const rel = path.relative(fs.realpathSync(checked), fs.realpathSync(root));
        return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
      } catch {
        return false;
      }
    })();
    const record: Reporter = {
      onInit(ctx) {
        const config = ctx.config as typeof ctx.config & { _cliFilters?: readonly string[]; standalone?: boolean };
        vitestCtx = ctx as typeof ctx & { filenamePattern?: readonly string[] };
        const otherProject = config.project.some((name) => vitestText(name) !== "node" && vitestText(name) !== "!browser");
        if (!underSpecCheck && (otherProject || (vitestMode(mode) !== "test" && vitestMode(mode) !== "nightly"))) return;
        const shard = config.shard;
        if (shard && Number.isInteger(shard.index) && Number.isInteger(shard.count) && shard.count >= 1 && shard.index >= 1 && shard.index <= shard.count) {
          activeShard = { index: shard.index, count: shard.count };
          activeReceipt = testShardReceipt(root, selected, shard.index, shard.count);
        } else {
          activeShard = undefined;
          activeReceipt = defaultReceipt;
        }
        fs.rmSync(activeReceipt, { force: true });
        const cli = config.cliOptions;
        const alternate = cli.config !== undefined && (!cli.config || path.relative(root, path.resolve(root, config.config ?? cli.config))
          !== CONFIG_NAMES.find((name) => fs.existsSync(path.join(root, name))));
        const filtered = alternate || cli.dir || config.allowOnly || config.watch || config.standalone || config.filters?.length || config._cliFilters?.length || vitestCtx.filenamePattern?.length
          || config.testNamePattern || config.related?.length || config.changed || config.cliExclude?.length || config.tagsFilter?.length;
        if (underSpecCheck && (otherProject || filtered || shard)) throw new Error("check needs the full Node suite. Remove filters and sharding from the test script and rerun check.");
        if (underSpecCheck || filtered || (shard && !activeShard)) return;
        fingerprint = withCheckMemo(() => testInputs(root, selected));
      },
      onTestRunStart(specifications) {
        scheduled.clear();
        complete = fingerprint !== undefined && !vitestCtx?.filenamePattern?.length && specifications.every((specification) => vitestText(specification.project.name) === "node"
          && !specification.testLines && !specification.testNamePattern && !specification.testIds && !specification.testTagsFilter);
        for (const specification of specifications) scheduled.add(specification.moduleId);
      },
      onTestRunEnd(modules, errors, reason) {
        if (reason !== "passed" || errors.length) return;
        if (modules.length && !modules.some((module) => !module.children.allTests("passed").next().done)) {
          if (underSpecCheck) throw new Error("Vitest ran no tests. Restore executable tests in the selected files and rerun check.");
          return;
        }
        if (!complete || !modules.length || modules.length !== scheduled.size
          || modules.some((module) => !module.ok() || !scheduled.has(module.moduleId))
          || fingerprint !== withCheckMemo(() => testInputs(root, selected))) return;
        writeWhole(activeReceipt, JSON.stringify(activeShard ? { fingerprint, shard: activeShard } : { fingerprint }));
      },
    };
    const generatedTests = {
      name: "vibestack-generated-tests",
      async configureVitest() {
        const sources = fs.globSync("src/**/*.{schema,contract}.{ts,vibe}", { cwd: root })
          .map((file) => file.split(path.sep).join("/"))
          .filter((file) => !/(?:^|\/)test\/fixtures?\//.test(file))
          .sort();
        if (fs.existsSync(path.join(root, GENERATED)) || sources.length > 0 || fs.globSync(["gen/*.effect.{ts,vibe}", "gen/*.store.ts"], { cwd: root }).length > 0)
          await (await import("./generate.ts")).main(root, sources);
      },
    };
    const vibePlugins: PluginOption[] = usesVibe(root) ? [(await import("vibelang-vite")).default()] : [];
    return {
      root,
      plugins: [...vibePlugins, ...plugins],
      resolve: { dedupe: ["vitest", "effect", "@effect/vitest", "@effect/platform-node"] },
      test: {
        server: { deps: { inline: ["@effect/vitest"], external: builtDependencies(root) } },
        reporters: ["default", record],
        allowOnly: false,
        passWithNoTests: true,
        attachmentsDir: ".cache/vitest/attachments",
        fsModuleCachePath: ".cache/vitest/modules",
        project: ["!browser"],
        sequence: { shuffle: false, seed: 1 },
        retry: 0,
        maxConcurrency: 3,
        testTimeout: selected === "nightly" ? 300_000 : 60_000,
        hookTimeout: 60_000,
        projects: [
          {
            extends: true,
            plugins: [generatedTests],
            test: { name: "node", include: [...tests, `${GENERATED}/**/*.test.ts`], exclude: ["**/node_modules/**", ...BROWSER], environment: "node" },
          },
          ...browser ? [{
            extends: true,
            test: {
              name: "browser",
              include: BROWSER,
              fileParallelism: false,
              browser: {
                enabled: true, provider: (await import("@vitest/browser-playwright")).playwright(), headless: true,
                instances: [{ browser: "chromium" as const }], screenshotFailures: true, trace: "retain-on-failure" as const,
              },
            },
          }] : [],
        ],
      },
    };
  });
