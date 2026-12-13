import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hostedCiWorkspace, hostedVerify } from "../../chromium.ts";
import { assignProofShard, syncSpecCacheRemote } from "../../commands.ts";
import { isFreshDist, pageInputs, resolveViteServeCommand } from "../../explore.ts";
import { stampsMatchRestored } from "../../installed.ts";
import type { Spec } from "../../parse.ts";
import { resolvePrefix } from "../../remote-cache.ts";
import { parseStamps, runtimeToolchainFrom, sameParsed } from "../../toolchain.ts";
import {
  hasCompleteTestReceipt,
  packageRunsFormalTools,
  pool,
  readValidTypecheckReceipt,
  testInputs,
  testReceipt,
  testShardReceipt,
  writeTypecheckReceipt,
} from "../../util.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "vibestack-ci-perf-"): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("U1: sharded test receipts, typecheck receipts, and remote spec-cache sync", () => {
  it("tracks forwarded workspace fixtures, configuration and imports from another generated owner", () => {
    const root = makeTempDir();
    const write = (file: string, data: string) => {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), data);
    };
    write("pnpm-workspace.yaml", "packages:\n  - apps/*\n");
    write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    write("package.json", JSON.stringify({ scripts: { test: "pnpm --filter @demo/web test" } }));
    write("apps/web/package.json", JSON.stringify({ name: "@demo/web", scripts: { test: "vitest run" } }));
    write("apps/web/test/demo.test.ts", 'import { step } from "../../api/gen/counter.ts";\n');
    const fingerprint = () => testInputs(path.join(root, "apps/web"));
    const saved = { NODE_PATH: process.env.NODE_PATH, CI: process.env.CI };
    try {
      const modules = path.join(root, "node_modules");
      const prefix = [path.join(modules, "vitest/node_modules"), modules, path.resolve(root, "../node_modules")].join(path.delimiter);
      const win = process.platform === "win32";
      const shim = "node_modules/.bin/" + (win ? "vitest.cmd" : "vitest");
      const launch = win ? `@SET "NODE_PATH=${prefix};%NODE_PATH%"` : `export NODE_PATH="${prefix}:$NODE_PATH"`;
      write("node_modules/vitest/package.json", JSON.stringify({ name: "vitest" }));
      write(shim, launch);
      const key = (...entries: string[]) => {
        process.env.NODE_PATH = entries.join(path.delimiter);
        return fingerprint();
      };
      delete process.env.CI;
      const clean = key();
      expect(clean).toBeTruthy();
      expect(key(prefix)).toBe(clean);
      const custom = key("first", "second");
      expect(custom).not.toBe(clean);
      expect(key(prefix, prefix, "first", "second")).toBe(custom);
      expect(key(prefix, "second", "first")).not.toBe(custom);
      expect(key("first", prefix, "second")).not.toBe(custom);
      expect(key(modules)).not.toBe(clean);
      process.env.CI = "true";
      expect(key(prefix)).not.toBe(clean);
      delete process.env.CI;
      write(shim, "echo " + launch);
      expect(key(prefix)).not.toBe(key());
      write(shim, launch);
      write("apps/web/package.json", JSON.stringify({ name: "@demo/web", scripts: { test: "vitest run && node report.js" } }));
      expect(key(prefix)).not.toBe(key());
      write("apps/web/package.json", JSON.stringify({ name: "@demo/web", scripts: { test: "vitest run" } }));
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    const first = fingerprint();
    expect(first).toBeTruthy();
    write("test/fixtures/input.json", "123");
    expect(fingerprint()).not.toBe(first);
    write("package.json", "{}");
    const independent = fingerprint();
    write("test/fixtures/input.json", "124");
    expect(fingerprint()).toBe(independent);
    write("vibestack.json", "{}");
    const configured = fingerprint();
    expect(configured).not.toBe(independent);
    write("apps/api/gen/counter.ts", "export const step = 1;");
    const generated = fingerprint();
    expect(generated).not.toBe(configured);
    write("apps/api/gen/counter.ts", "export const step = 2;");
    expect(fingerprint()).not.toBe(generated);
    const owner = path.join(root, "apps/web");
    const declare = (input: string) => write("apps/web/turbo.json", JSON.stringify({
      extends: ["//"], tasks: { test: { inputs: ["$TURBO_DEFAULT$", input] } },
    }));
    declare("$TURBO_ROOT$/modules/*/data/**/*.json");
    const other = () => (["types", "driver"] as const).map((kind) => testInputs(owner, "normal", kind));
    const otherBefore = other();
    const empty = fingerprint();
    const peer = "modules/peer/data/products/price.json";
    write(peer, JSON.stringify({ price: 1 }));
    const included = fingerprint();
    expect(included).toBeTruthy();
    expect(included).not.toBe(empty);
    write("modules/peer/test/check.json", "{}");
    write("modules/peer/data/notes.txt", "unrelated");
    expect(fingerprint()).toBe(included);
    write(peer, JSON.stringify({ price: 2 }));
    expect(testInputs(owner, "normal", "tests", { fresh: true })).not.toBe(included);
    expect(other()).toEqual(otherBefore);
    fs.unlinkSync(path.join(root, peer));
    expect(fingerprint()).toBe(empty);
    fs.symlinkSync(path.join(root, "apps/api/gen"), path.join(root, "modules/peer/data/linked"), "junction");
    expect(fingerprint()).toBeUndefined();
    fs.unlinkSync(path.join(root, "modules/peer/data/linked"));
    declare("$TURBO_ROOT$/../outside.vibe");
    expect(fingerprint()).toBeUndefined();
    declare("!$TURBO_ROOT$/modules/*/data/**/*.json");
    expect(fingerprint()).toBeUndefined();
    write("apps/web/turbo.json", '{"tasks":{"test":{"inputs":[');
    expect(fingerprint()).toBeUndefined();
  });

  it("accepts complete 1..N sharded test receipts and rejects incomplete or mismatched shards", () => {
    const dir = makeTempDir();
    const fp = "abc123fingerprint";
    expect(hasCompleteTestReceipt(dir, "normal", fp)).toBe(false);

    fs.mkdirSync(path.join(dir, ".cache"), { recursive: true });
    fs.writeFileSync(testReceipt(dir), JSON.stringify({ fingerprint: fp, shard: { index: 1, count: 3 } }));
    expect(hasCompleteTestReceipt(dir, "normal", fp)).toBe(false);
    fs.writeFileSync(testShardReceipt(dir, "normal", 1, 3), JSON.stringify({ fingerprint: fp, shard: { index: 1, count: 3 } }));
    fs.writeFileSync(testShardReceipt(dir, "normal", 2, 3), JSON.stringify({ fingerprint: fp, shard: { index: 2, count: 3 } }));
    expect(hasCompleteTestReceipt(dir, "normal", fp)).toBe(false);

    fs.writeFileSync(testShardReceipt(dir, "normal", 3, 3), JSON.stringify({ fingerprint: "stale", shard: { index: 3, count: 3 } }));
    expect(hasCompleteTestReceipt(dir, "normal", fp)).toBe(false);

    fs.writeFileSync(testShardReceipt(dir, "normal", 3, 3), JSON.stringify({ fingerprint: fp, shard: { index: 3, count: 3 } }));
    expect(hasCompleteTestReceipt(dir, "normal", fp)).toBe(true);

    fs.writeFileSync(testReceipt(dir, "nightly"), JSON.stringify({ fingerprint: fp }));
    expect(hasCompleteTestReceipt(dir, "nightly", fp)).toBe(true);
  });

  it("invalidates test and driver results when Node resolution or the runtime environment changes", () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, "package.json"), "{}");
    const inputs = () => (["tests", "driver", "types"] as const).map((read) => testInputs(dir, "normal", read));
    const before = inputs();
    for (const key of ["NODE_ENV", "NODE_PATH", "NODE_OPTIONS", "NODE_PRESERVE_SYMLINKS", "NODE_PRESERVE_SYMLINKS_MAIN", "TZ", "CI"]) {
      const old = process.env[key];
      try {
        process.env[key] = key === "TZ" ? (old === "UTC" ? "America/New_York" : "UTC") : "changed";
        expect(inputs().map((value, i) => value !== before[i]), key).toEqual([true, true, false]);
      } finally {
        if (old === undefined) delete process.env[key];
        else process.env[key] = old;
      }
    }
    expect(inputs()).toEqual(before);
  });

  it("checks package receipts against the declared Turbo test environment for each owner", () => {
    const root = makeTempDir();
    fs.writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n");
    fs.writeFileSync(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    fs.writeFileSync(path.join(root, "package.json"), '{"private":true}');
    fs.writeFileSync(path.join(root, "turbo.json"), JSON.stringify({
      globalEnv: ["SAMPLE_REGION"],
      tasks: { test: {}, "@sample/widget#test": { env: ["DEVICE_TARGET"] } },
    }));
    const owners = ["widget", "sibling"].map((name) => {
      const dir = path.join(root, "apps", name);
      fs.mkdirSync(path.join(dir, ".cache"), { recursive: true });
      fs.mkdirSync(path.join(dir, "test"));
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@sample/" + name, scripts: { test: "vitest run" } }));
      const variable = name === "widget" ? "DEVICE_TARGET" : "SIBLING_MODE";
      fs.writeFileSync(path.join(dir, "test/defaults.test.ts"), [
        'import { expect, it } from "vitest";',
        `it("uses defaults", () => expect([process.env.${variable}, process.env.SAMPLE_REGION]).toEqual([undefined, undefined]));`,
      ].join("\n"));
      return dir;
    });
    fs.writeFileSync(path.join(owners[1], "turbo.json"), JSON.stringify({
      extends: ["//"], tasks: { test: { env: ["SIBLING_MODE"] } },
    }));
    const cached = () => owners.map((dir) => hasCompleteTestReceipt(dir, "normal", testInputs(dir)!));
    try {
      for (const name of ["DEVICE_TARGET", "SAMPLE_REGION", "SIBLING_MODE"]) vi.stubEnv(name, undefined);
      for (const dir of owners) {
        const fingerprint = testInputs(dir);
        expect(fingerprint).toBeTruthy();
        fs.writeFileSync(testReceipt(dir), JSON.stringify({ fingerprint }));
      }
      vi.stubEnv("UNRELATED_TARGET", "untracked");
      expect(cached()).toEqual([true, true]);
      const keys = new Set([testInputs(owners[0])]);
      for (const target of ["", "device-a", "device-b"]) {
        vi.stubEnv("DEVICE_TARGET", target);
        expect(cached()).toEqual([false, true]);
        keys.add(testInputs(owners[0]));
      }
      expect(keys.size).toBe(4);
      vi.stubEnv("DEVICE_TARGET", undefined);
      expect(cached()).toEqual([true, true]);
      vi.stubEnv("SIBLING_MODE", "debug");
      expect(cached()).toEqual([true, false]);
      vi.stubEnv("SIBLING_MODE", undefined);
      vi.stubEnv("SAMPLE_REGION", "west");
      expect(cached()).toEqual([false, false]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("writes and validates typecheck receipts and invalidates on source edits", () => {
    const dir = makeTempDir();
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "tc-receipt-app", type: "module" }));
    fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["src"] }));
    fs.writeFileSync(path.join(dir, "src", "index.ts"), "export const x: number = 1;\n");

    const before = testInputs(dir, "normal", "types");
    expect(before).toBeTruthy();
    expect(writeTypecheckReceipt(dir, "vibelang")).toBe(true);
    expect(readValidTypecheckReceipt(dir, "vibelang", before!)).toBeDefined();
    expect(readValidTypecheckReceipt(dir, "tsc", before!)).toBeUndefined();

    fs.writeFileSync(path.join(dir, "src", "index.ts"), "export const x: number = 2;\n");
    const after = testInputs(dir, "normal", "types");
    expect(after).not.toBe(before);
    expect(readValidTypecheckReceipt(dir, "vibelang", after!)).toBeUndefined();
  });

  it("pushes and pulls .spec-cache packs via Turbo v8 artifact API", async () => {
    const store = new Map<string, Buffer>();
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const slug = url.searchParams.get("slug") ?? "";
      if (req.method === "POST" && url.pathname === "/v8/artifacts") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const { hashes = [] } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { hashes?: string[] };
          const out: Record<string, { size: number; taskDurationMs: number } | null> = {};
          for (const h of hashes) {
            const bytes = store.get(`${slug}:${h.toLowerCase()}`);
            out[h] = bytes ? { size: bytes.length, taskDurationMs: 0 } : null;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(out));
        });
        return;
      }
      const m = url.pathname.match(/^\/v8\/artifacts\/([a-f0-9]+)$/);
      if (!m) {
        res.writeHead(404);
        res.end();
        return;
      }
      const key = `${slug}:${m[1]}`;
      if (req.method === "PUT") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          store.set(key, Buffer.concat(chunks));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ urls: [req.url] }));
        });
        return;
      }
      if (req.method === "GET") {
        const bytes = store.get(key);
        if (!bytes) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(bytes.length) });
        res.end(bytes);
        return;
      }
      res.writeHead(405);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const apiUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

    try {
      const writerWorktree = makeTempDir("vs-cache-writer-");
      const readerWorktree = makeTempDir("vs-cache-reader-");
      const writerCache = path.join(writerWorktree, ".spec-cache");
      fs.mkdirSync(writerCache, { recursive: true });
      const entryName = "prove-0123456789abcdef01234567.json.zst";
      const why = JSON.stringify({ stage: "prove", subject: "app", at: new Date().toISOString(), parts: { k: "v" } });
      const payload = JSON.stringify({ ok: true });
      const entryBytes = zstdCompressSync(Buffer.from(`${why}\n${payload}`, "utf8"));
      fs.writeFileSync(path.join(writerCache, entryName), entryBytes);

      const pushed = await syncSpecCacheRemote({
        root: writerWorktree,
        action: "push",
        apiUrl,
        token: "t".repeat(48),
        slug: "custom-team",
        repoKey: "org/demo",
      });
      expect(pushed.trouble).toBeNull();
      expect(pushed.harvested).toBe(1);
      expect(pushed.pushed).toBeGreaterThanOrEqual(1);
      expect([...store.keys()].some((k) => k.startsWith("custom-team:"))).toBe(true);

      const pulled = await syncSpecCacheRemote({
        root: readerWorktree,
        action: "pull",
        apiUrl,
        token: "t".repeat(48),
        slug: "custom-team",
        repoKey: "org/demo",
      });
      expect(pulled.trouble).toBeNull();
      expect(pulled.pulled).toBeGreaterThanOrEqual(1);
      expect(pulled.seeded).toBeGreaterThanOrEqual(1);
      const seededFile = path.join(readerWorktree, ".spec-cache", entryName);
      expect(fs.existsSync(seededFile)).toBe(true);
      expect(fs.readFileSync(seededFile).equals(entryBytes)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("U2: restored CI cache stamp matching", () => {
  it("matches tar-restored stamps under CI=true while still rejecting in-place edits and non-CI mismatches", () => {
    const prevCi = process.env.CI;
    const prevGha = process.env.GITHUB_ACTIONS;
    try {
      delete process.env.CI;
      delete process.env.GITHUB_ACTIONS;
      const recorded = "1:100:42:1700000000123456789:1700000000123456789:384";
      expect(stampsMatchRestored(recorded, "2:200:42:1700000000123456789:1700000009000000000:384")).toBe(false);

      process.env.CI = "true";
      expect(stampsMatchRestored(recorded, "2:200:42:1700000000123456789:1700000009000000000:384")).toBe(true);
      expect(stampsMatchRestored(recorded, "2:200:42:1700000000000000000:1700000009000000000:384")).toBe(true);
      expect(stampsMatchRestored(recorded, "1:100:42:1700000000123456789:1700000009000000000:384")).toBe(false);
      expect(stampsMatchRestored(recorded, "2:200:43:1700000000123456789:1700000009000000000:384")).toBe(false);

      expect(stampsMatchRestored(recorded, "2:200:42:1700000000000000000:1700000009000000000:448")).toBe(false);

      const dir = makeTempDir();
      const file = path.join(dir, "tool.dll");
      fs.writeFileSync(file, "payload-bytes");
      const stat = fs.statSync(file, { bigint: true });
      const shiftedStamp = `${stat.dev + 1n}:${stat.ino + 1n}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs + 5000n}:${stat.mode & 0o700n}`;
      expect(sameParsed(parseStamps([[file, shiftedStamp]]), true)).toBe(true);
      const inPlaceEdited = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs + 5000n}:${stat.mode & 0o700n}`;
      expect(sameParsed(parseStamps([[file, inPlaceEdited]]), true)).toBe(false);
    } finally {
      if (prevCi === undefined) delete process.env.CI;
      else process.env.CI = prevCi;
      if (prevGha === undefined) delete process.env.GITHUB_ACTIONS;
      else process.env.GITHUB_ACTIONS = prevGha;
    }
  });
});

describe("U3: generalized lazy Chromium workspace detection", () => {
  it("recognizes any repository workflow and job name on GitHub Actions", () => {
    const saved = {
      GITHUB_ACTIONS: process.env.GITHUB_ACTIONS,
      GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY,
      GITHUB_WORKFLOW_REF: process.env.GITHUB_WORKFLOW_REF,
      GITHUB_WORKSPACE: process.env.GITHUB_WORKSPACE,
      GITHUB_JOB: process.env.GITHUB_JOB,
      GITHUB_RUN_ID: process.env.GITHUB_RUN_ID,
      GITHUB_RUN_ATTEMPT: process.env.GITHUB_RUN_ATTEMPT,
    };
    try {
      const repoRoot = path.resolve(import.meta.dirname, "../../..");
      process.env.GITHUB_ACTIONS = "true";
      process.env.GITHUB_REPOSITORY = "org/downstream-app";
      process.env.GITHUB_WORKFLOW_REF = "org/downstream-app/.github/workflows/check.yml@refs/heads/main";
      process.env.GITHUB_WORKSPACE = repoRoot;
      process.env.GITHUB_JOB = "check-browser";
      process.env.GITHUB_RUN_ID = "12345";
      process.env.GITHUB_RUN_ATTEMPT = "1";

      expect(hostedCiWorkspace()).toBe(repoRoot);
      if (process.platform === "linux") {
        expect(hostedVerify()?.workspace).toBe(repoRoot);
      }
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe("U5: weighted proof sharding", () => {
  it("partitions specs deterministically across shards with full coverage", () => {
    const dir = makeTempDir();
    const specs: Spec[] = ["alpha", "beta", "gamma", "delta", "epsilon"].map((name, i) => ({
      name,
      file: `spec/${name}.md`,
      stories: [],
      rules: Array.from({ length: i + 1 }, (_, r) => ({ heading: `R${r}`, code: "pure val x: int = 1", line: 1 })),
      imports: [],
      kinds: [],
      instances: [],
      qnt: "module m {}",
      prose: "",
    })) as unknown as Spec[];

    const seen: string[] = [];
    for (let shard = 1; shard <= 3; shard++) {
      const assigned = assignProofShard(specs, dir, shard, 3);
      seen.push(...assigned.modules);
    }
    expect(seen.sort()).toEqual(["alpha", "beta", "delta", "epsilon", "gamma"]);
  });
});

describe("U6: runtime toolchain split and narrowed formal tool detection", () => {
  it("strips formal tools from runtime toolchain fingerprint", () => {
    const full = { platform: "linux", dafny: { version: "4.11" }, z3: { version: "4.12" }, node: { version: "26.13.0" } };
    expect(runtimeToolchainFrom(full)).toEqual({ platform: "linux", dafny: null, z3: null, node: { version: "26.13.0" } });
  });

  it("does not treat ordinary child_process usage as formal tools and skips evaluator lookup", () => {
    const dir = makeTempDir();
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "plain-cli", scripts: { test: "vitest run" } }));
    fs.writeFileSync(path.join(dir, "src", "exec.ts"), 'import { spawnSync } from "node:child_process";\nexport const run = () => spawnSync("echo");\n');

    expect(packageRunsFormalTools(dir, "tests")).toBe(false);

    const prevQuintHome = process.env.QUINT_HOME;
    try {
      process.env.QUINT_HOME = path.join(dir, "empty-quint-home");
      expect(testInputs(dir, "normal", "tests")).toBeTruthy();
    } finally {
      if (prevQuintHome === undefined) delete process.env.QUINT_HOME;
      else process.env.QUINT_HOME = prevQuintHome;
    }

    fs.writeFileSync(path.join(dir, "src", "formal.ts"), 'import { check } from "vibestack/formal";\nexport const c = check;\n');
    expect(packageRunsFormalTools(dir, "tests")).toBe(true);
  });
});

describe("U7: configurable remote-cache prefix and vite preview explore command", () => {
  it("resolves CACHE_PREFIX with default fallback and slash normalization", () => {
    expect(resolvePrefix(undefined)).toBe("lalalune/vibestack/");
    expect(resolvePrefix("   ")).toBe("lalalune/vibestack/");
    expect(resolvePrefix("ExampleOrg/sample-app")).toBe("ExampleOrg/sample-app/");
    expect(resolvePrefix("/org/repo/")).toBe("org/repo/");
  });

  it("uses vite preview when dist/index.html is fresh and falls back to vite when stale or absent", async () => {
    const dir = makeTempDir();
    fs.mkdirSync(path.join(dir, "node_modules", ".bin"), { recursive: true });
    fs.writeFileSync(path.join(dir, "node_modules", ".bin", "vite"), "#!/bin/sh\n", { mode: 0o755 });
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "web-app", scripts: { dev: "vite" } }));
    fs.writeFileSync(path.join(dir, "index.html"), '<!doctype html><script type="module" src="/src/main.ts"></script>');
    fs.writeFileSync(path.join(dir, "src", "main.ts"), "console.log(1);\n");

    expect(isFreshDist(dir)).toBe(false);
    expect(resolveViteServeCommand(dir, "dev")).not.toContain(" preview ");

    const past = new Date(Date.now() - 10_000);
    for (const f of ["package.json", "index.html", path.join("src", "main.ts")]) {
      fs.utimesSync(path.join(dir, f), past, past);
    }
    fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
    fs.writeFileSync(path.join(dir, "dist", "index.html"), "<!doctype html><script></script>");

    expect(isFreshDist(dir)).toBe(false);
    const { build } = await import("vite");
    const { vibestackVite } = await import("../../vite.ts");
    await build({ root: dir, logLevel: "silent", plugins: vibestackVite({ tokens: false, mobile: false, vibelangHmr: false }) });
    expect(isFreshDist(dir)).toBe(true);
    expect(resolveViteServeCommand(dir, "dev")).toContain(" preview --host 127.0.0.1 --port 0 --strictPort=false");

    const prior = process.env.VITE_TEST_ORIGIN;
    try {
      process.env.VITE_TEST_ORIGIN = `${prior ?? ""}/changed`;
      expect(isFreshDist(dir)).toBe(false);
    } finally {
      if (prior === undefined) delete process.env.VITE_TEST_ORIGIN;
      else process.env.VITE_TEST_ORIGIN = prior;
    }
    const source = path.join(dir, "src", "main.ts");
    fs.writeFileSync(source, "console.log(2);\n");
    fs.utimesSync(source, past, past);
    expect(isFreshDist(dir)).toBe(false);
    fs.writeFileSync(source, "console.log(1);\n");
    fs.utimesSync(source, past, past);
    expect(isFreshDist(dir)).toBe(true);
    const future = new Date(Date.now() + 10_000);
    fs.utimesSync(source, future, future);
    expect(isFreshDist(dir)).toBe(false);
    expect(resolveViteServeCommand(dir, "dev")).not.toContain(" preview ");
    fs.utimesSync(source, past, past);
    if (process.platform !== "win32") {
      const linked = path.join(dir, "public", "linked.txt");
      fs.mkdirSync(path.dirname(linked));
      fs.symlinkSync(source, linked);
      expect(pageInputs(dir)).toBeUndefined();
      expect(isFreshDist(dir)).toBe(false);
      fs.rmSync(path.dirname(linked), { recursive: true });
    }
    fs.rmSync(path.join(dir, "dist", "assets"), { recursive: true });
    expect(isFreshDist(dir)).toBe(false);
    fs.rmSync(path.join(dir, ".cache", "vite-preview.json"));
    fs.mkdirSync(path.join(dir, ".cache", "vite-preview.json"));
    await build({ root: dir, logLevel: "silent", plugins: vibestackVite({ tokens: false, mobile: false, vibelangHmr: false }) });
    expect(fs.existsSync(path.join(dir, "dist", "index.html"))).toBe(true);
    expect(isFreshDist(dir)).toBe(false);
  });
});

describe("bounded package concurrency for the tests stage", () => {
  it("runs at most the given number at once and throws only after every lane stops", async () => {
    let running = 0;
    let most = 0;
    const finished: number[] = [];
    const work = async (n: number) => {
      running++;
      most = Math.max(most, running);
      await new Promise((resolve) => setImmediate(resolve));
      running--;
      if (n === 0) throw new Error("first failed");
      finished.push(n);
      return n * 2;
    };
    expect(await pool([1, 2, 3, 4, 5], work, 2)).toEqual([2, 4, 6, 8, 10]);
    expect(most).toBe(2);
    finished.length = 0;
    await expect(pool([0, 1, 2, 3], work, 2)).rejects.toThrow("first failed");
    expect(running).toBe(0);
    expect(finished).toEqual([1, 2, 3]);
  });
});
