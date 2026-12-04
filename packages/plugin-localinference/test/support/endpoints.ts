// spec/localInference/models.md, "Each change to the local models has a route of its own that sends its step, and the models are read over one more"
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { compilerCommand, findCompiler } from "vibelang/project";

const packageDir = resolve(import.meta.dirname, "../..");
const repo = resolve(packageDir, "../..");
const specFile = "spec/localInference/models.md";
const fixture = "test/fixtures/endpoint-misuse.vibe";

interface Ran {
  readonly status: number;
  readonly said: string;
}

interface Compiled {
  readonly refused: readonly number[];
  readonly misuses: readonly number[];
  readonly said: string;
}

function ran(command: string, args: readonly string[], cwd: string): Promise<Ran> {
  return new Promise((done) => {
    execFile(command, args, { cwd, encoding: "utf8", env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" }, maxBuffer: 64 * 1024 * 1024, timeout: 600_000, killSignal: "SIGKILL" }, (failure, stdout, stderr) => {
      const code = failure?.code;
      done({ status: failure === null ? 0 : typeof code === "number" ? code : 1, said: stripVTControlCharacters(`${stdout}${stderr}`) });
    });
  });
}

export function repoText(file: string): Promise<string> {
  return readFile(join(repo, file), "utf8");
}

export async function generated(edit: (spec: string) => string): Promise<Ran & { readonly spec: string }> {
  const spec = edit(await repoText(specFile));
  const root = await mkdtemp(join(tmpdir(), "endpoint-refusals-"));
  try {
    await writeFile(join(root, "package.json"), await repoText("vibestack/examples/order/package.json"));
    await mkdir(dirname(join(root, specFile)), { recursive: true });
    await writeFile(join(root, specFile), spec);
    return { ...(await ran(process.execPath, [join(repo, "vibestack/spec.ts"), "gen"], root)), spec };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export async function misuseCompiled(): Promise<Compiled> {
  const lines = (await readFile(join(packageDir, fixture), "utf8")).split("\n");
  const from = lines.findIndex((line) => line.includes("function misuses"));
  const misuses = lines.flatMap((line, at) => (at > from && /local(?:Route|Read)\(/.test(line) ? [at + 1] : []));
  const [compiler, args] = compilerCommand(findCompiler(packageDir), ["--noEmit", "-p", "test/fixtures"]);
  const { said } = await ran(compiler, args, packageDir);
  const refused = [...new Set([...said.matchAll(/endpoint-misuse\.vibe(?:\((\d+),\d+\):|:(\d+):\d+ -) error TS/g)].map((found) => Number(found[1] ?? found[2])))].sort((a, b) => a - b);
  return { refused, misuses, said };
}
