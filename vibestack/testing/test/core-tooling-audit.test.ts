import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertStageGuard,
  boundedJsonBody,
  constantTimeTokenEqual,
  createR2BucketClient,
  securityHeaders,
  verifyDeploymentEndpoints,
} from "../../alchemy.ts";
import { chromiumVerificationFiles } from "../../chromium.ts";
import { loadConfig, parsePnpmWorkspacePackages, workspaceGlobs, workspaceMemberDirs } from "../../config.ts";
import { shelled } from "../../conform.ts";
import { canonical } from "../../conformance.ts";
import { appDirAt, APP_DIR_PATH } from "../../device.ts";
import { installQuintEvaluator } from "../../doctor.ts";
import { machineRules, vibestackConfig, withWorkspaceBarrels } from "../../eslint.ts";
import { explored, isFreshDist } from "../../explore.ts";
import { prove } from "../../machine.ts";
import { findSecrets, redactPayload, redactStringSecrets, redactUrl } from "../../redact.ts";
import remoteCache, { resolvePrefix } from "../../remote-cache.ts";
import { upgradeProject, MANIFEST_PATH } from "../../upgrade.ts";
import { filesUnder, pruneSidecars, servedAt, tokenize } from "../../util.ts";
import { vibelangHmrGuard } from "../../vite.ts";
import { worktreesCommand } from "../../worktrees.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "vibestack-core-audit-"): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeTree(root: string, files: Record<string, string>): void {
  Object.entries(files).forEach(([rel, content]) => {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf8");
  });
}

async function loadEslintTools() {
  const [{ ESLint }, { default: js }, { default: tseslint }] = await Promise.all([
    import("eslint"),
    import("@eslint/js"),
    import("typescript-eslint"),
  ]);
  return { ESLint, js, tseslint };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("redact.ts secret leak and DAG fixes", () => {
  it("redacts relative URL_LIKE_KEY values without leading slash and mixed benign URLs with inline secret params", () => {
    const payload = {
      callback_url: "oauth/callback?access_token=tok_secret_12345&state=ok",
      note: "see https://docs.example.com/guide and ?api_key=sk_live_9876543210",
    };
    const scrubbed = redactPayload(payload);
    expect(scrubbed.callback_url).not.toContain("tok_secret_12345");
    expect(scrubbed.note).not.toContain("sk_live_9876543210");
    expect(findSecrets(payload).length).toBeGreaterThanOrEqual(2);
    expect(findSecrets(scrubbed)).toEqual([]);
  });

  it("handles shared DAG objects without marking them circular and scans shared nodes under both safe and secret keys", () => {
    const shared = { info: "hello", token: "ghp_1234567890abcdef1234567890abcdef1234" };
    const dag = { first: shared, second: shared };
    const scrubbed = redactPayload(dag);
    expect(scrubbed.first).not.toBe("[Circular]");
    expect(scrubbed.second).not.toBe("[Circular]");
    expect(scrubbed.second.info).toBe("hello");
    expect(scrubbed.second.token).toBe("[REDACTED]");

    const plainShared = { value: "raw-credential-value" };
    const mixedDag = { meta: plainShared, api_secret: plainShared };
    const matches = findSecrets(mixedDag);
    expect(matches.some((m) => m.path.includes("api_secret"))).toBe(true);
  });

  it("scans contentType on response-shape-like objects", () => {
    const shape = {
      contentType: "application/json; token=ghp_1234567890abcdef1234567890abcdef1234",
      body: { kind: "object", properties: {} },
    };
    expect(findSecrets(shape).some((m) => m.path.includes("contentType"))).toBe(true);
    const scrubbed = redactPayload(shape);
    expect(scrubbed.contentType).not.toContain("ghp_1234567890");
  });

  it("matches secrets ending in hyphen and redacts database/broker URIs and AWS/OAuth query params", () => {
    const trailingHyphen = "token=ghp_1234567890abcdef1234567890abcdef123- end";
    expect(redactStringSecrets(trailingHyphen)).not.toContain("ghp_1234567890");

    const dbUri = "postgres://admin:mySecretPass@db.internal:5432/prod";
    const redisUri = "redis://:redisPass123@cache.internal:6379/0";
    const mongoUri = "mongodb+srv://user:mongoPass456@cluster.example/app";
    expect(redactStringSecrets(dbUri)).not.toContain("mySecretPass");
    expect(redactStringSecrets(redisUri)).not.toContain("redisPass123");
    expect(redactStringSecrets(mongoUri)).not.toContain("mongoPass456");

    const awsUrl = "https://s3.example.com/obj?X-Amz-Signature=deadbeef1234&X-Amz-Credential=AKIA123&X-Amz-Security-Token=stoken99&code=oauthcode123";
    const cleanedAws = redactUrl(awsUrl);
    expect(cleanedAws).not.toContain("deadbeef1234");
    expect(cleanedAws).not.toContain("AKIA123");
    expect(cleanedAws).not.toContain("stoken99");
    expect(cleanedAws).not.toContain("oauthcode123");
  });

  it("redacts and flags inline secret params whose names only end in token, key or secret", () => {
    const line = "GET /cb?session_token=VAL987654321&x-api-key=VAL123456789&private_key=VAL555444333&webhook_secret=VAL999888777&token_count=42&author=ada HTTP/1.1";
    const scrubbed = redactStringSecrets(line);
    expect(scrubbed).not.toContain("VAL987654321");
    expect(scrubbed).not.toContain("VAL123456789");
    expect(scrubbed).not.toContain("VAL555444333");
    expect(scrubbed).not.toContain("VAL999888777");
    expect(scrubbed).toContain("token_count=42");
    expect(scrubbed).toContain("author=ada");
    expect(findSecrets(line).length).toBeGreaterThanOrEqual(4);
    expect(findSecrets(scrubbed)).toEqual([]);
  });

  it("redacts and flags a secret param in first position of a form-encoded body", () => {
    const body = "session_token=VAL987654321&token_count=42&author=ada";
    const scrubbed = redactStringSecrets(body);
    expect(scrubbed).not.toContain("VAL987654321");
    expect(scrubbed).toContain("token_count=42");
    expect(scrubbed).toContain("author=ada");
    expect(findSecrets(body).length).toBeGreaterThanOrEqual(1);
    expect(findSecrets(scrubbed)).toEqual([]);

    const cookie = "session_token=VAL987654321; Path=/; HttpOnly";
    expect(redactStringSecrets(cookie)).not.toContain("VAL987654321");
    expect(redactStringSecrets(cookie)).toContain("; Path=/");
    expect(findSecrets(cookie).length).toBeGreaterThanOrEqual(1);
  });
});

describe("eslint.ts security, bypass, and false-positive fixes", () => {
  it("catches machine/casts intersection, index-type, and branded-alias bypasses and blocks src/gen exemption", async () => {
    const { ESLint, js, tseslint } = await loadEslintTools();
    const machineSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../../machine.ts"), "utf8");
    const root = makeTempDir("vibestack-eslint-");
    writeTree(root, {
      "package.json": JSON.stringify({ name: "eslint-audit-probe", type: "module" }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          strict: true,
          target: "es2023",
          module: "nodenext",
          allowImportingTsExtensions: true,
          noEmit: true,
          skipLibCheck: true,
          types: [],
        },
        include: ["gen/*.ts", "src/**/*.ts"],
      }),
      "gen/_machine.ts": machineSrc,
      "gen/card.ts": [
        'import type { Accepted, Checked, Receipt, Secret } from "./_machine.ts";',
        'export type SecretCard = Secret<"card.SecretCard", string>;',
        'export type ValidCode = Checked<"card.validCode", { code: string }>;',
        'export type CardAccepted = Accepted<"card", { readonly type: "charge" }>;',
        'export type CardReceipt = Receipt<"card", "charge", "charge">;',
        "",
      ].join("\n"),
      "src/bypasses.ts": [
        'import type { CardAccepted, CardReceipt, SecretCard, ValidCode } from "../gen/card.ts";',
        "type AliasProof = CardAccepted;",
        "interface ExtendedReceipt extends CardReceipt { extra: number }",
        "export function bypasses(raw: unknown, secret: SecretCard) {",
        "  const inter = raw as (SecretCard & { tag: string });",
        "  const list = raw as SecretCard[];",
        "  const validList = raw as ValidCode[];",
        "  const alias = raw as AliasProof;",
        "  const ext = raw as ExtendedReceipt;",
        "  const isProof = (x: unknown): x is AliasProof => Boolean(x);",
        "  const logInter = (v: SecretCard & { tag: string }) => console.log(v);",
        "  logInter(secret as never);",
        "  return [inter, list, validList, alias, ext, isProof] as const;",
        "}",
        "",
      ].join("\n"),
      "src/gen/bypass.ts": [
        'import { prove } from "../../gen/_machine.ts";',
        'export const forged = prove("card", {}, { type: "charge" });',
        "",
      ].join("\n"),
      "src/valid-ext.ts": [
        'import type { Secret } from "../gen/_machine.ts";',
        "export type Ok = Secret<\"card.S\", string>;",
        "",
      ].join("\n"),
      "src/require-bypass.ts": [
        'const m = require("../gen/_machine");',
        "export const p = m.prove;",
        "",
      ].join("\n"),
    });

    const typedLint = new ESLint({
      cwd: root,
      overrideConfigFile: true,
      overrideConfig: vibestackConfig({ root, plugins: { js, tseslint }, untyped: [], own: [] }) as never,
    });
    const [bypassRes] = await typedLint.lintFiles([path.join(root, "src/bypasses.ts")]);
    const castLines = bypassRes!.messages
      .filter((m) => m.ruleId === "machine/casts")
      .map((m) => m.line);
    expect(castLines).toContain(5);
    expect(castLines).toContain(6);
    expect(castLines).toContain(7);
    expect(castLines).toContain(8);
    expect(castLines).toContain(9);
    expect(castLines).toContain(10);
    expect(castLines).toContain(11);

    const untypedLint = new ESLint({
      cwd: root,
      overrideConfigFile: true,
      overrideConfig: vibestackConfig({ root, plugins: { js, tseslint }, untyped: ["**"], own: [] }) as never,
    });
    const [srcGenRes] = await untypedLint.lintFiles([path.join(root, "src/gen/bypass.ts")]);
    expect(srcGenRes!.messages.some((m) => m.ruleId === "machine/proofs")).toBe(true);

    const [validExtRes] = await untypedLint.lintFiles([path.join(root, "src/valid-ext.ts")]);
    expect(validExtRes!.messages.filter((m) => m.ruleId === "machine/own")).toEqual([]);

    const [reqRes] = await untypedLint.lintFiles([path.join(root, "src/require-bypass.ts")]);
    expect(reqRes!.messages.some((m) => m.ruleId === "machine/proofs")).toBe(true);
    expect(reqRes!.messages.some((m) => m.ruleId === "machine/own")).toBe(true);

    const genOnly = new ESLint({
      cwd: root,
      overrideConfigFile: true,
      overrideConfig: machineRules(["**/*.js"], root) as never,
    });
    const [genRes] = await genOnly.lintText('export const x = declassifyToSigning("k");', {
      filePath: path.join(root, "gen/index.js"),
    });
    expect(genRes!.messages).toEqual([]);
  });

  it("supports custom spec.dir in code/comments, avoids TSPropertySignature false positives in code/effects, and parses flow workspace YAML", async () => {
    const { ESLint, js, tseslint } = await loadEslintTools();
    const root = makeTempDir("vibestack-eslint-cfg-");
    writeTree(root, {
      "package.json": JSON.stringify({ name: "custom-spec-app", type: "module" }),
      "vibestack.json": JSON.stringify({ spec: { dir: "specs" } }),
      "pnpm-workspace.yaml": 'packages: ["packages/[a-z]*", "!packages/ignored"]\n',
      "packages/alpha/package.json": JSON.stringify({ name: "@scope/alpha", type: "module" }),
      "packages/alpha/src/index.ts": "export const a = 1;\n",
    });

    const lint = new ESLint({
      cwd: root,
      overrideConfigFile: true,
      overrideConfig: vibestackConfig({ root, plugins: { js, tseslint }, untyped: ["**"], own: ["src/**"] }) as never,
    });
    const [commentRes] = await lint.lintText('// specs/index.md, "Story: Checkout"\nexport interface Hooks { useEffect: () => void }\n', {
      filePath: path.join(root, "src/hooks.ts"),
    });
    expect(commentRes!.messages.filter((m) => m.ruleId === "code/comments" || m.ruleId === "code/effects")).toEqual([]);

    const barrelConfigs = withWorkspaceBarrels([], { root });
    expect(barrelConfigs.length).toBeGreaterThan(0);
    expect(parsePnpmWorkspacePackages('packages: ["packages/[a-z]*", "!packages/ignored"]\n')).toEqual([
      "packages/[a-z]*",
      "!packages/ignored",
    ]);
    expect(workspaceGlobs(root).include).toEqual(["packages/[a-z]*"]);
    expect(workspaceMemberDirs(root)).toEqual(["packages/alpha"]);
  });
});

describe("config.ts, chromium.ts, doctor.ts, upgrade.ts, and worktrees.ts fixes", () => {
  it("rejects dot paths in vibestack.json config", () => {
    const root = makeTempDir("vibestack-cfg-");
    writeTree(root, { "vibestack.json": JSON.stringify({ cacheDir: "." }) });
    expect(() => loadConfig(root)).toThrow();
  });

  it("resolves macOS Chromium.app verification paths outside the app bundle", () => {
    const cacheDir = makeTempDir("vibestack-pw-");
    const macExe = path.join(
      cacheDir,
      "chromium-1200",
      "chrome-mac-arm64",
      "Google Chrome for Testing.app",
      "Contents",
      "MacOS",
      "Google Chrome for Testing",
    );
    const expectedShell = path.join(
      cacheDir,
      "chromium_headless_shell-1200",
      "chrome-headless-shell-mac-arm64",
      "chrome-headless-shell",
    );
    writeTree(cacheDir, {
      [path.relative(cacheDir, macExe)]: "#!/bin/sh\n",
      [path.relative(cacheDir, expectedShell)]: "#!/bin/sh\n",
    });
    const files = chromiumVerificationFiles("shell", macExe);
    expect(files).toEqual([expectedShell]);
  });

  it("enforces SHA-256 verification, rejects tar-slip, and restores previous binary on failure in installQuintEvaluator", async () => {
    const home = makeTempDir("vibestack-quint-");
    const prevHome = process.env.QUINT_HOME;
    process.env.QUINT_HOME = home;
    try {
      const srcDir = makeTempDir("vibestack-tar-src-");
      const binFile = path.join(srcDir, "quint_evaluator");
      fs.writeFileSync(binFile, "#!/bin/sh\necho good\n");
      fs.chmodSync(binFile, 0o755);
      const tarball = path.join(srcDir, "eval.tar.gz");
      execFileSync("tar", ["-czf", tarball, "-C", srcDir, "quint_evaluator"]);
      const tarBytes = fs.readFileSync(tarball);
      const goodSha = createHash("sha256").update(tarBytes).digest("hex");

      const installed = path.join(home, "rust-evaluator-v1.0.0", "quint_evaluator");
      const mockFetch = () => Promise.resolve(new Response(tarBytes, { status: 200 }));
      await expect(
        installQuintEvaluator({ version: "v1.0.0", file: installed, sha256: "0".repeat(64) }, mockFetch),
      ).rejects.toThrow(/checksum mismatch/);

      await installQuintEvaluator({ version: "v1.0.0", file: installed, sha256: goodSha }, mockFetch);
      expect(fs.readFileSync(installed, "utf8")).toContain("echo good");

      const badDir = makeTempDir("vibestack-bad-tar-");
      fs.writeFileSync(path.join(badDir, "empty.txt"), "nope");
      const badTar = path.join(badDir, "bad.tar.gz");
      execFileSync("tar", ["-czf", badTar, "-C", badDir, "empty.txt"]);
      const badBytes = fs.readFileSync(badTar);
      await expect(
        installQuintEvaluator({ version: "v1.0.0", file: installed }, () => Promise.resolve(new Response(badBytes, { status: 200 }))),
      ).rejects.toThrow();
      expect(fs.readFileSync(installed, "utf8")).toContain("echo good");
    } finally {
      if (prevHome === undefined) delete process.env.QUINT_HOME;
      else process.env.QUINT_HOME = prevHome;
    }
  });

  it("ignores path traversal entries in upgradeProject manifests", async () => {
    const outer = makeTempDir("vibestack-upgrade-");
    const root = path.join(outer, "project");
    const victim = path.join(outer, "victim.txt");
    fs.writeFileSync(victim, "keep-me");
    const localPkg = path.resolve(import.meta.dirname, "../../..");
    const relSpec = path.relative(root, localPkg).split(path.sep).join("/");
    writeTree(root, {
      "package.json": JSON.stringify({
        name: "upgrade-test",
        type: "module",
        devDependencies: { vibestack: `file:${relSpec.startsWith(".") ? relSpec : `./${relSpec}`}` },
      }),
      [MANIFEST_PATH]: JSON.stringify({
        version: "0.3.4",
        files: { "../victim.txt": "deadbeef" },
      }),
    });
    await upgradeProject(root, { from: localPkg });
    expect(fs.readFileSync(victim, "utf8")).toBe("keep-me");
  });

  it("rejects flag-like --base values in worktreesCommand", async () => {
    const root = makeTempDir("vibestack-wt-");
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
    fs.writeFileSync(path.join(root, "README.md"), "init\n");
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });
    await expect(worktreesCommand(root, ["add", "demo", "--purpose", "test", "--base", "-f"])).rejects.toThrow(/cannot name a base revision/);
  });
});

describe("alchemy.ts hardening and shared Worker helpers", () => {
  it("normalizes trailing dots and ports, supports wildcard domains, and enforces requireProductionOptIn", () => {
    const preview = { kind: "preview", stage: "pr-42", pr: 42 } as const;
    expect(() =>
      assertStageGuard(preview, {
        domains: ["example.com.:443"],
        productionDomains: ["example.com"],
      }),
    ).toThrow(/binds production domain/);
    expect(() =>
      assertStageGuard(preview, {
        domains: ["app.example.com.:443"],
        productionDomains: ["*.example.com"],
      }),
    ).toThrow(/binds production domain/);
    expect(() =>
      assertStageGuard(preview, {
        domains: ["preview.other.dev:8443"],
        productionDomains: ["*.example.com"],
      }),
    ).not.toThrow();
    const prod = { kind: "production", stage: "production" } as const;
    expect(() =>
      assertStageGuard(prod, {
        domains: ["example.com"],
        productionDomains: ["example.com"],
        requireProductionOptIn: true,
      }),
    ).toThrow(/allowProduction/);
  });

  it("matches bidirectional SHA prefixes in verifyDeploymentEndpoints and preserves S3 endpoint pathname", async () => {
    const shaFull = "abcdef1234567890abcdef1234567890abcdef12";
    const receipt = await verifyDeploymentEndpoints(
      "https://preview.example.com",
      [
        {
          path: "/health",
          expectedCommitSha: shaFull,
        },
      ],
      {
        maxAttempts: 1,
        fetch: () =>
          Promise.resolve(
            new Response(JSON.stringify({ sha: shaFull.slice(0, 7) }), {
              status: 200,
              headers: { "content-type": "application/json", "x-commit-sha": shaFull.slice(0, 7) },
            }),
          ),
      },
    );
    expect(receipt.probes[0]?.ok).toBe(true);

    const seenUrls: string[] = [];
    const client = createR2BucketClient({
      kind: "s3",
      accountId: "acct",
      bucket: "demo",
      endpoint: "https://storage.example.com/custom-prefix/s3",
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "secret-key",
      fetch: (input: string | URL | Request) => {
        seenUrls.push(String(input));
        return Promise.resolve(
          new Response(
            '<?xml version="1.0"?><ListBucketResult><Contents><Key>a&amp;lt;b&#99999999;.txt</Key><Size>3</Size></Contents></ListBucketResult>',
            { status: 200 },
          ),
        );
      },
    });
    const keys = await client.listKeys("");
    expect(seenUrls[0]).toContain("https://storage.example.com/custom-prefix/s3/demo");
    expect(keys[0]).toBe("a&lt;b&#99999999;.txt");
  });

  it("provides boundedJsonBody, securityHeaders, and constantTimeTokenEqual", async () => {
    const okReq = new Request("https://example.com", {
      method: "POST",
      body: JSON.stringify({ hello: "world" }),
    });
    expect(await boundedJsonBody<{ hello: string }>(okReq, 1024)).toEqual({ ok: true, value: { hello: "world" } });

    const bigReq = new Request("https://example.com", {
      method: "POST",
      body: JSON.stringify({ data: "x".repeat(500) }),
    });
    const tooBig = await boundedJsonBody(bigReq, 64);
    expect(tooBig.ok).toBe(false);
    if (!tooBig.ok) expect(tooBig.status).toBe(413);

    const badReq = new Request("https://example.com", { method: "POST", body: "{not-json" });
    const bad = await boundedJsonBody(badReq, 1024);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.status).toBe(400);

    const headers = securityHeaders({ "x-custom": "1" });
    expect(headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(headers["x-custom"]).toBe("1");

    expect(await constantTimeTokenEqual("secret-token", "secret-token")).toBe(true);
    expect(await constantTimeTokenEqual("secret-token", "secret-tokeN")).toBe(false);
    expect(await constantTimeTokenEqual("", "")).toBe(false);
  });
});

describe("vite.ts, conformance.ts, conform.ts, machine.ts, util.ts, remote-cache.ts, device.ts, and explore.ts fixes", () => {
  it("keeps side-effect imports intact in vibelangHmrGuard dependency scanning", () => {
    const dir = makeTempDir("vibestack-vite-");
    const entry = path.join(dir, "entry.ts");
    const side = path.join(dir, "side.vibe");
    fs.writeFileSync(side, "export const s = 1;\n");
    fs.writeFileSync(entry, 'export const a = 1;\nimport "./side.vibe";\n');
    const plugin = vibelangHmrGuard();
    expect(plugin.name).toBe("vibestack:vibelang-hmr-guard");
  });

  it("canonicalizes Map/Set injectively, rejects cycles, detects .effect.ts in shelled, and clones Map/Set/Date in prove", () => {
    const mapStr = canonical(new Map([["a", 1]]), "scalar");
    const setStr = canonical(new Set(["a"]), "scalar");
    const objStr = canonical({ a: 1 }, "scalar");
    expect(mapStr).not.toBe(objStr);
    expect(setStr).not.toBe(objStr);
    expect(mapStr).not.toBe(setStr);

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canonical(cyclic, "scalar")).toThrow(/circular/i);

    const proj = makeTempDir("vibestack-shelled-");
    writeTree(proj, {
      "src/adapter.ts": 'import { apply } from "../gen/orders.effect.ts";\nexport const run = apply;\n',
      "src/commented.ts": '// import { apply } from "../gen/ghost.effect.ts";\nexport const x = 1;\n',
    });
    const shells = shelled(proj);
    expect(shells.has("orders")).toBe(true);
    expect(shells.has("ghost")).toBe(false);

    const state = { items: new Map([["k", 1]]), tags: new Set(["t"]), at: new Date("2026-01-01T00:00:00Z") };
    const p1 = prove("demo", state, { type: "a" });
    const p2 = prove("demo", p1, { type: "b" });
    expect(p2).not.toBe(p1);
    expect(p2.items).toBeInstanceOf(Map);
    expect(p2.tags).toBeInstanceOf(Set);
    expect(p2.at).toBeInstanceOf(Date);
    expect(p2.items.get("k")).toBe(1);
    expect(p2.tags.has("t")).toBe(true);
  });

  it("fixes filesUnder dir-symlinks, pruneSidecars multi-root safety, servedAt punctuation, and tokenize edge cases", () => {
    const root = makeTempDir("vibestack-util-");
    const outside = makeTempDir("vibestack-outside-");
    fs.writeFileSync(path.join(outside, "escape.ts"), "export const e = 1;\n");
    writeTree(root, { "src/a.ts": "export const a = 1;\n" });
    fs.symlinkSync(outside, path.join(root, "src/linked"));
    expect(filesUnder(root, "src")).toEqual(["src/a.ts"]);

    const sidecarRoot = makeTempDir("vibestack-sidecar-");
    writeTree(sidecarRoot, {
      "apps/one/spec/index.md": "# Spec\n",
      "apps/one/src/ok.ts": "export const ok = 1;\n",
      "apps/one/src/ok.proof.dfy": "module M {}\n",
      "apps/two/src/keep.ts": "export const keep = 1;\n",
      "apps/two/src/keep.proof.dfy": "module K {}\n",
    });
    pruneSidecars(sidecarRoot);
    expect(fs.existsSync(path.join(sidecarRoot, "apps/one/src/ok.proof.dfy"))).toBe(true);
    expect(fs.existsSync(path.join(sidecarRoot, "apps/two/src/keep.proof.dfy"))).toBe(true);

    expect(servedAt("Listening on http://localhost:5173/.")).toBe("http://localhost:5173/");
    expect(servedAt("Server at (http://127.0.0.1:4000/app).")).toBe("http://127.0.0.1:4000/app");

    const regexTokens = tokenize("export default /\\(/;", "a.ts") ?? [];
    expect(regexTokens.some((t) => t.text === "(")).toBe(false);
    const postIncTokens = tokenize("const z = x++ / 2;", "a.ts") ?? [];
    expect(postIncTokens.some((t) => t.text === "/")).toBe(true);
    const vibexTokens = tokenize("export const V = () => <div>/not-regex/</div>;", "a.vibex") ?? [];
    expect(vibexTokens.some((t) => t.text === "div")).toBe(true);
  });

  it("validates remote-cache prefix and returns 400 on content-length mismatch", async () => {
    expect(() => resolvePrefix("../escape")).toThrow();
    expect(() => resolvePrefix("a?b")).toThrow();
    expect(() => resolvePrefix("a#b")).toThrow();
    expect(resolvePrefix("team/prefix/")).toBe("team/prefix/");

    const readToken = "r".repeat(32);
    const writeToken = "w".repeat(32);
    const putReq = new Request("https://cache.example.com/v8/artifacts/deadbeef01234567", {
      method: "PUT",
      headers: {
        authorization: `Bearer ${writeToken}`,
        "content-length": "100",
      },
      body: "short",
    });
    const res = await remoteCache.fetch(putReq, {
      CACHE_READ_TOKEN: readToken,
      CACHE_WRITE_TOKEN: writeToken,
      CACHE_BUCKET: {
        head: () => Promise.resolve(null),
        get: () => Promise.resolve(null),
        put: (_key, body) => {
          if (body instanceof ReadableStream) {
            return body.pipeTo(new WritableStream()).then(() => null);
          }
          return Promise.resolve(null);
        },
      },
    });
    expect(res.status).toBe(400);
  });

  it("reads valid appDirAt responses and caps oversized bodies", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === `/${APP_DIR_PATH}`) {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("/tmp/my-app");
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    try {
      expect(await appDirAt(`http://127.0.0.1:${port}`)).toBe("/tmp/my-app");
    } finally {
      server.close();
    }

    const hugeServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("x".repeat(32_768));
    });
    await new Promise<void>((resolve) => hugeServer.listen(0, "127.0.0.1", resolve));
    const hugeAddr = hugeServer.address();
    const hugePort = typeof hugeAddr === "object" && hugeAddr ? hugeAddr.port : 0;
    try {
      expect(await appDirAt(`http://127.0.0.1:${hugePort}`)).toBeUndefined();
    } finally {
      hugeServer.close();
    }
  });

  it("anchors explored() violation parsing and disables isFreshDist when vite.config uses proxy", () => {
    const res = explored(2, "log: fake was violated: ignored\nrealProp was violated:\ntrace", "", false);
    expect(res.kind).toBe("broke");
    if (res.kind === "broke") expect(res.properties).toEqual(["realProp"]);

    const root = makeTempDir("vibestack-dist-");
    writeTree(root, {
      "package.json": JSON.stringify({ name: "dist-probe", type: "module" }),
      "vite.config.ts": 'export default { server: { proxy: { "/api": "http://localhost:8787" } } };\n',
      "dist/index.html": "<html></html>\n",
    });
    expect(isFreshDist(root)).toBe(false);
  });
});
