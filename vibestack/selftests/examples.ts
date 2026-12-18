import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { parse as parseYaml } from "yaml";
import { act } from "../action.ts";
import { entry, recall, store } from "../cache.ts";
import { modules } from "../parse.ts";
import { generated, readSpecs, typecheckAll } from "../pipeline.ts";
import { bin, exec } from "../run.ts";
import { harnessFiles, simulate } from "../simulate.ts";
import { sha } from "../util.ts";

const EXAMPLES = "vibestack/examples";

export function exampleNames(root: string): string[] {
  const examples = path.join(root, EXAMPLES);
  return fs.readdirSync(examples)
    .filter((name) => fs.statSync(path.join(examples, name), { throwIfNoEntry: false })?.isDirectory())
    .sort();
}

// The examples are the tools' own subjects: checked here, where the tools test themselves, and never by an application
// built on them, whose check reaches only its own packages and whose installed toolchain carries no example.
export async function exampleCheckKeys(root: string, turbo: string): Promise<Map<string, string>> {
  const planned = await exec(turbo, ["run", "//#selftest:examples", "--dry=json", "--cache=local:w"], root, { ...process.env, TURBO_TELEMETRY_DISABLED: "1" });
  assert.equal(planned.status, 0, planned.stderr);
  const Schema = await import("effect/Schema");
  const plan = Schema.decodeUnknownSync(Schema.Struct({
    globalCacheInputs: Schema.Record(Schema.String, Schema.Unknown),
    tasks: Schema.Array(Schema.Struct({
      taskId: Schema.String,
      inputs: Schema.Record(Schema.String, Schema.String),
      command: Schema.String,
      dependencies: Schema.Array(Schema.String),
      envMode: Schema.String,
      environmentVariables: Schema.Record(Schema.String, Schema.Unknown),
      resolvedTaskDefinition: Schema.Struct({ cache: Schema.Boolean }),
    })),
  }))(JSON.parse(planned.stdout));
  const task = plan.tasks.find(({ taskId }) => taskId === "//#selftest:examples");
  assert.ok(task);
  if (task.dependencies.length || !task.resolvedTaskDefinition.cache) return new Map();
  const { inputs, ...settings } = task;
  const common: [string, string][] = [];
  const examples = new Map<string, [string, string][]>();
  for (const [file, hash] of Object.entries(inputs).sort(([a], [b]) => a.localeCompare(b))) {
    const name = file.startsWith(`${EXAMPLES}/`) ? file.slice(EXAMPLES.length + 1).split("/", 1)[0] : undefined;
    if (!name) common.push([file, hash]);
    else {
      const owned = examples.get(name) ?? [];
      owned.push([file, hash]);
      examples.set(name, owned);
    }
  }
  const shared = sha(JSON.stringify(plan.globalCacheInputs), JSON.stringify(settings), JSON.stringify(common));
  return new Map([...examples].map(([name, owned]) => [name, sha(shared, JSON.stringify(owned))]));
}

function rootStoreDir(project: string): string | undefined {
  const manifest = path.join(project, "node_modules/.modules.yaml");
  if (!fs.existsSync(manifest)) return undefined;
  const parsed = parseYaml(fs.readFileSync(manifest, "utf8")) as { storeDir?: unknown } | null;
  return typeof parsed?.storeDir === "string" && path.isAbsolute(parsed.storeDir) ? parsed.storeDir : undefined;
}

export async function verifySimulatorParity(label: string, root: string, quint: string): Promise<{ typechecked: number; simulated: number }> {
  const apart = (files: Record<string, { text: string }>) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(root, "apart-")));
    for (const [file, { text }] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
    return dir;
  };
  const traces = (dir: string, prefix = "") => Object.fromEntries(fs.readdirSync(dir)
    .filter((f) => f.startsWith(prefix) && f.endsWith(".itf.json"))
    .map((f) => [f.slice(prefix.length), fs.readFileSync(path.join(dir, f), "utf8").replace(/"description":"[^"]*","timestamp":\d+/, "")]));
  const memory = { root, fresh: true, used: new Set<string>() };
  const specs = readSpecs(root);
  const typed = typecheckAll(memory, specs);
  const models = new Map();
  const prepared = [];
  for (const spec of specs) {
    const model = generated(root, spec, await typed.get(spec.name)!, models);
    prepared.push({ spec, model });
  }
  const counts = await Promise.all(prepared.map(async ({ spec, model }) => {
    const files = modules(spec, specs);
    const args = ["typecheck", "--out", "ir.json", `${spec.name}.qnt`];
    const dir = apart(files);
    const [cli, worker] = await Promise.all([
      exec(quint, args, dir),
      act(memory, "simulator", args, { tempPrefix: "vibestack-typecheck-" }, files),
    ]);
    assert.deepEqual([worker.status, worker.files["ir.json"] === fs.readFileSync(path.join(dir, "ir.json"), "utf8")], [cli.status, true], `${label}: ${spec.name}`);
    if (!model.harness.includes("val inv")) return { typechecked: 1, simulated: 0 };
    const harness = { memory, model, files: harnessFiles(spec, specs, model) };
    const run = await simulate(harness, "inv", 5, 50);
    const main = `${model.name}.run.qnt`;
    const reference = apart(harness.files);
    const said = await exec(quint, ["run", main, ...run.again.split(` gen/${main} `)[1].split(" "), "--n-traces", "5", "--out-itf", "cli-{seq}.itf.json"], reference);
    assert.equal(said.status, run.broken ? 1 : 0, `${label}: ${spec.name}: ${said.stderr}`);
    const written = traces(path.join(root, `gen/traces/${model.name}.inv.step`));
    assert.ok(Object.keys(written).length > 0, `${label}: ${spec.name}`);
    assert.deepEqual(written, traces(reference, "cli-"), `${label}: ${spec.name}: ${run.again}`);
    return { typechecked: 1, simulated: 1 };
  }));
  return {
    typechecked: counts.reduce((sum, item) => sum + item.typechecked, 0),
    simulated: counts.reduce((sum, item) => sum + item.simulated, 0),
  };
}

async function verifyExampleSimulatorParity(project: string, name: string, onCleanup: (fn: () => void) => void): Promise<void> {
  const specSource = path.join(project, EXAMPLES, name, "spec");
  if (!fs.existsSync(specSource)) return;
  const quint = path.join(project, "node_modules/.bin", process.platform === "win32" ? "quint.cmd" : "quint");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `spec-example-parity-${name}-`)));
  onCleanup(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(specSource, path.join(root, "spec"), { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
  const { typechecked, simulated } = await verifySimulatorParity(name, root, quint);
  assert.ok(typechecked >= 1 && simulated >= 1, `${name}: ${JSON.stringify({ typechecked, simulated })}`);
}

if (import.meta.main) describe("the standalone examples", { concurrency: Math.min(4, os.availableParallelism()) }, () => {
  const project = path.resolve(import.meta.dirname, "../..");
  const turbo = () => bin("turbo", project);
  const storeDir = rootStoreDir(project);
  let keys: Map<string, string> | undefined;
  const completed: { name: string; key: string; memory: { root: string; fresh: boolean; used: Set<string> }; receipt: Awaited<ReturnType<typeof entry>> }[] = [];
  before(async () => { keys = await exampleCheckKeys(project, turbo()); });
  after(async () => {
    if (!completed.length) return;
    const current = await exampleCheckKeys(project, turbo());
    for (const item of completed) if (current.get(item.name) === item.key) store(item.memory, item.receipt, true);
  });
  for (const name of exampleNames(project)) {
    test(`the ${name} example installs from its own lock file and passes its check with --frozen against its committed spec/lock.json, its page explored where it has one`, async (context) => {
      const example = path.join(project, EXAMPLES, name);
      const memory = { root: example, fresh: false, used: new Set<string>() };
      const key = keys?.get(name);
      const receipt = key ? await entry(example, "tests", "standalone example check", { inputs: key }) : undefined;
      if (receipt && recall(memory, receipt) === true) {
        context.diagnostic("Reused a complete standalone install and check for these inputs");
        return;
      }
      const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
      const installArgs = ["install", "--frozen-lockfile", "--ignore-workspace", ...(storeDir ? ["--store-dir", storeDir] : [])];
      const installed = await exec(pnpm, installArgs, example);
      assert.equal(installed.status, 0, installed.stdout + installed.stderr);
      // An example runs the tools of this checkout rather than installing them, and finds them where an installed project has them.
      const tools = path.join(example, "node_modules/vibestack");
      if (!fs.lstatSync(tools, { throwIfNoEntry: false })) fs.symlinkSync(project, tools, "dir");
      const checked = await exec(pnpm, ["check", "--frozen"], example);
      assert.equal(checked.status, 0, `${checked.stdout}${checked.stderr}`.trim().split("\n").slice(-80).join("\n"));
      if (fs.existsSync(path.join(example, "emulators/manifest.json"))) {
        const specCli = path.join(project, "vibestack/spec.ts");
        const emuStatus = await exec(process.execPath, [specCli, "emulate", "status", "--json"], example);
        assert.equal(emuStatus.status, 0, `${emuStatus.stdout}${emuStatus.stderr}`);
        const parsed = JSON.parse(emuStatus.stdout) as { ok?: boolean; summary?: { stale?: number } };
        assert.equal(parsed.ok, true, `${name} emulate status: ${emuStatus.stdout}`);
        assert.equal(parsed.summary?.stale, 0, `${name} has stale emulators: ${emuStatus.stdout}`);
        const emuAudit = await exec(process.execPath, [specCli, "emulate", "audit", "--json"], example);
        assert.equal(emuAudit.status, 0, `${emuAudit.stdout}${emuAudit.stderr}`);
        assert.equal((JSON.parse(emuAudit.stdout) as { ok?: boolean }).ok, true, `${name} emulate audit: ${emuAudit.stdout}`);
      }
      if (receipt && key) completed.push({ name, key, memory, receipt });
    });
    if (name !== "order") {
      test(`the ${name} example simulator workers write the IR quint typecheck writes and the traces quint run writes byte for byte`, async (context) => {
        await verifyExampleSimulatorParity(project, name, (fn) => context.after(fn));
      });
    }
  }
});
