import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  attachQaProbes,
  clearQaCache,
  computeStoryFingerprint,
  createQaFingerprintMemo,
  defineStoryFlow,
  discoverStories,
  findStories,
  getChangedFiles,
  getCurrentBranch,
  getDefaultBranch,
  OVERFLOW_CHECK_SCRIPT,
  planQa,
  QA_INDEX_FILE,
  QA_INDEX_VERSION,
  QA_RECEIPTS_FILE,
  readQaReceipts,
  recordQaReceipt,
  recordQaReceipts,
  resolveSurgicalTestFilter,
  runQaCommand,
  slugifyStory,
  writeEvidenceBundle,
  type QaConsoleMessageLike,
  type QaPageLike,
  type QaResponseLike,
} from "../index.ts";

const cite = (specPath: string, title: string): string => `${specPath}, "${title}"`;
const tempDirs: string[] = [];

function makeProject(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-qa-test-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  return dir;
}

function writeFile(root: string, rel: string, content: string): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

function initGitRepo(root: string): void {
  const run = (args: string[]) => {
    const res = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  };
  run(["init", "-b", "main"]);
  run(["config", "user.email", "qa-test@example.com"]);
  run(["config", "user.name", "QA Test"]);
  run(["add", "-A"]);
  run(["commit", "-m", "initial"]);
}

function makeTwoStoryProject(): string {
  return makeProject({
    "package.json": JSON.stringify({ name: "qa-fixture", type: "module" }, null, 2),
    "spec/index.md": [
      "# Sample App",
      "",
      "## Domain",
      "",
      "### Shared counter",
      "",
      "```quint",
      "type Count = int",
      "```",
      "",
      "## Story: Create item",
      "",
      "A user creates a new item with a non-empty title.",
      "",
      "### Title must be non-empty",
      "",
      "Empty titles are rejected.",
      "",
      "```quint",
      'pure def canCreate(title: str): bool = title != ""',
      "```",
      "",
      "## Story: Delete item",
      "",
      "A user deletes an existing item by id.",
      "",
      "### Deleted items are removed",
      "",
      "Deleting removes the item from the list.",
      "",
      "```quint",
      "pure def canDelete(count: Count): bool = count > 0",
      "```",
      "",
      "## Story: Export report",
      "",
      "A user exports a report.",
      "",
    ].join("\n"),
    "src/helpers/format.ts": 'export const normalizeTitle = (s: string) => s.trim();\n',
    "src/create.ts": [
      `// ${cite("spec/index.md", "Story: Create item")}`,
      'import { normalizeTitle } from "./helpers/format.js";',
      "export const createItem = (title: string) => normalizeTitle(title);",
      "",
    ].join("\n"),
    "src/delete.ts": [
      `// ${cite("spec/index.md", "Deleted items are removed")}`,
      "export const deleteItem = (items: string[], id: string) => items.filter((item) => item !== id);",
      "",
    ].join("\n"),
    "test/create.test.ts": [
      `// ${cite("spec/index.md", "Story: Create item")}`,
      'import { describe, expect, it } from "vitest";',
      'import { createItem } from "../src/create.ts";',
      'describe("create item", () => {',
      '  it("trims title", () => { expect(createItem("  hi  ")).toBe("hi"); });',
      "});",
      "",
    ].join("\n"),
    "test/delete.test.ts": [
      `// ${cite("spec/index.md", "Story: Delete item")}`,
      'import { describe, expect, it } from "vitest";',
      'import { deleteItem } from "../src/delete.ts";',
      'describe("delete item", () => {',
      '  it("removes id", () => { expect(deleteItem(["a", "b"], "a")).toEqual(["b"]); });',
      "});",
      "",
    ].join("\n"),
  });
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("qa stories discovery", () => {
  it("extracts Story headings from spec/**/*.md and maps citing src/test/qa files", () => {
    const root = makeTwoStoryProject();
    writeFile(root, "qa/create.flow.ts", `// ${cite("spec/index.md", "Story: Create item")}\nexport const flow = true;\n`);

    const stories = discoverStories(root);
    expect(stories.map((s) => s.title)).toEqual([
      "Story: Create item",
      "Story: Delete item",
      "Story: Export report",
    ]);

    const createStory = stories[0];
    expect(createStory.id).toBe(cite("spec/index.md", "Story: Create item"));
    expect(createStory.slug).toBe(slugifyStory("spec/index.md", "Story: Create item"));
    expect(createStory.rules.map((r) => r.key)).toEqual(["Story: Create item / Title must be non-empty"]);
    expect(createStory.srcFiles).toEqual(["src/create.ts"]);
    expect(createStory.testFiles).toEqual(["test/create.test.ts"]);
    expect(createStory.qaFiles).toEqual(["qa/create.flow.ts"]);
    expect(createStory.coverage).toBe("covered");

    // Rule-level citations map back to the parent story too.
    const deleteStory = stories[1];
    expect(deleteStory.srcFiles).toEqual(["src/delete.ts"]);
    expect(deleteStory.testFiles).toEqual(["test/delete.test.ts"]);
    expect(deleteStory.coverage).toBe("covered");

    // Stories with no test or QA citations are marked uncovered.
    const exportStory = stories[2];
    expect(exportStory.testFiles).toEqual([]);
    expect(exportStory.qaFiles).toEqual([]);
    expect(exportStory.coverage).toBe("uncovered");

    expect(findStories(stories, "Create item").map((s) => s.id)).toEqual([createStory.id]);
    expect(findStories(stories, createStory.slug).map((s) => s.id)).toEqual([createStory.id]);
  });

  it("supports monorepo owner packages under apps/<area>", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ name: "mono-root", private: true }, null, 2),
      "spec/app/index.md": [
        "# App",
        "",
        "## Story: Greet visitor",
        "",
        "Visitor receives a greeting.",
        "",
      ].join("\n"),
      "apps/app/package.json": JSON.stringify({ name: "@repo/app", type: "module" }, null, 2),
      "apps/app/src/greet.ts": `// ${cite("spec/app/index.md", "Story: Greet visitor")}\n` + 'export const greet = (n: string) => `Hi ${n}`;\n',
      "apps/app/test/greet.test.ts": `// ${cite("spec/app/index.md", "Story: Greet visitor")}\nexport const ok = true;\n`,
    });

    const stories = discoverStories(root);
    expect(stories).toHaveLength(1);
    expect(stories[0].owner).toBe("apps/app");
    expect(stories[0].srcFiles).toEqual(["apps/app/src/greet.ts"]);
    expect(stories[0].testFiles).toEqual(["apps/app/test/greet.test.ts"]);
    expect(stories[0].coverage).toBe("covered");
  });
});

describe("qa caching and surgical invalidation", () => {
  it("marks new stories as new, caches after pass receipt, and invalidates ONLY affected stories", () => {
    const root = makeTwoStoryProject();
    const initialPlan = planQa(root, { changed: true });

    const byTitle = (plan: ReturnType<typeof planQa>, title: string) =>
      plan.stories.find((e) => e.story.title === title)!;

    expect(byTitle(initialPlan, "Story: Create item").status).toBe("new");
    expect(byTitle(initialPlan, "Story: Delete item").status).toBe("new");
    expect(byTitle(initialPlan, "Story: Export report").status).toBe("uncovered");
    expect(initialPlan.selectedStories.map((e) => e.story.title)).toEqual([
      "Story: Create item",
      "Story: Delete item",
    ]);

    // Record passing receipts for both covered stories.
    for (const entry of initialPlan.selectedStories) {
      recordQaReceipt(root, {
        storyId: entry.story.id,
        fingerprint: entry.fingerprint,
        status: "pass",
        testFiles: entry.story.testFiles,
        durationMs: 12,
      });
    }

    expect(fs.existsSync(path.join(root, QA_RECEIPTS_FILE))).toBe(true);
    const cachedPlan = planQa(root, { changed: true });
    expect(byTitle(cachedPlan, "Story: Create item").status).toBe("cached");
    expect(byTitle(cachedPlan, "Story: Delete item").status).toBe("cached");
    expect(cachedPlan.selectedStories).toEqual([]);
    expect(cachedPlan.selectedTestFiles).toEqual([]);

    // 1. Editing a citing src/ file invalidates ONLY "Story: Create item".
    writeFile(
      root,
      "src/create.ts",
      `// ${cite("spec/index.md", "Story: Create item")}\nimport { normalizeTitle } from "./helpers/format.js";\nexport const createItem = (title: string) => normalizeTitle(title).toUpperCase();\n`,
    );
    const afterSrcEdit = planQa(root, { changed: true });
    expect(byTitle(afterSrcEdit, "Story: Create item").status).toBe("stale");
    expect(byTitle(afterSrcEdit, "Story: Delete item").status).toBe("cached");
    expect(afterSrcEdit.selectedStories.map((e) => e.story.title)).toEqual(["Story: Create item"]);

    // Re-cache "Story: Create item".
    recordQaReceipt(root, {
      storyId: byTitle(afterSrcEdit, "Story: Create item").story.id,
      fingerprint: byTitle(afterSrcEdit, "Story: Create item").fingerprint,
      status: "pass",
    });

    // 2. Editing an imported helper invalidates ONLY "Story: Create item".
    writeFile(root, "src/helpers/format.ts", "export const normalizeTitle = (s: string) => s.trim().replace(/\\s+/g, ' ');\n");
    const afterHelperEdit = planQa(root, { changed: true });
    expect(byTitle(afterHelperEdit, "Story: Create item").status).toBe("stale");
    expect(byTitle(afterHelperEdit, "Story: Delete item").status).toBe("cached");

    // Re-cache "Story: Create item".
    recordQaReceipt(root, {
      storyId: byTitle(afterHelperEdit, "Story: Create item").story.id,
      fingerprint: byTitle(afterHelperEdit, "Story: Create item").fingerprint,
      status: "pass",
    });

    // 3. Editing only "Story: Delete item"'s prose invalidates ONLY "Story: Delete item".
    const specPath = path.join(root, "spec/index.md");
    const updatedSpec = fs.readFileSync(specPath, "utf8").replace(
      "A user deletes an existing item by id.",
      "A user permanently deletes an existing item by id.",
    );
    fs.writeFileSync(specPath, updatedSpec, "utf8");
    const afterProseEdit = planQa(root, { changed: true });
    expect(byTitle(afterProseEdit, "Story: Create item").status).toBe("cached");
    expect(byTitle(afterProseEdit, "Story: Delete item").status).toBe("stale");

    // Re-cache "Story: Delete item".
    recordQaReceipt(root, {
      storyId: byTitle(afterProseEdit, "Story: Delete item").story.id,
      fingerprint: byTitle(afterProseEdit, "Story: Delete item").fingerprint,
      status: "pass",
    });

    // 4. Adding/editing emulators/manifest.json (`entries` schema from vibestack/emulate) & referenced emulator files invalidates stories.
    writeFile(root, "emulators/payments.ts", "export const mode = 'v1';\n");
    writeFile(
      root,
      "emulators/manifest.json",
      JSON.stringify({
        version: 1,
        entries: [{ service: "payments", files: ["emulators/payments.ts"], status: "unverified" }],
      }, null, 2),
    );
    const afterManifestAdd = planQa(root, { changed: true });
    expect(byTitle(afterManifestAdd, "Story: Create item").status).toBe("stale");
    expect(byTitle(afterManifestAdd, "Story: Delete item").status).toBe("stale");

    // Cache with manifest v1, then edit referenced emulator file -> stale again.
    for (const entry of afterManifestAdd.selectedStories) {
      recordQaReceipt(root, { storyId: entry.story.id, fingerprint: entry.fingerprint, status: "pass" });
    }
    expect(planQa(root, { changed: true }).selectedStories).toEqual([]);

    writeFile(root, "emulators/payments.ts", "export const mode = 'v2';\n");
    const afterEmulatorEdit = planQa(root, { changed: true });
    expect(byTitle(afterEmulatorEdit, "Story: Create item").status).toBe("stale");

    // 5. Side-effect relative imports after external imports and .js -> .tsx/.vibe imports are tracked.
    writeFile(root, "src/helpers/setup.ts", "export const ready = 1;\n");
    writeFile(root, "src/helpers/widget.tsx", "export const widget = () => 'v1';\n");
    writeFile(
      root,
      "src/create.ts",
      [
        `// ${cite("spec/index.md", "Story: Create item")}`,
        'import { describe } from "vitest";',
        'import "./helpers/setup.ts";',
        'import { widget } from "./helpers/widget.js";',
        'import { normalizeTitle } from "./helpers/format.js";',
        "export const createItem = (title: string) => `${normalizeTitle(title)}:${widget()}:${Boolean(describe)}`;",
        "",
      ].join("\n"),
    );
    const afterSideEffectWire = planQa(root, { changed: true });
    const wiredCreate = byTitle(afterSideEffectWire, "Story: Create item");
    expect(wiredCreate.closureFiles).toContain("src/helpers/setup.ts");
    expect(wiredCreate.closureFiles).toContain("src/helpers/widget.tsx");
    recordQaReceipt(root, { storyId: wiredCreate.story.id, fingerprint: wiredCreate.fingerprint, status: "pass" });
    writeFile(root, "src/helpers/setup.ts", "export const ready = 2;\n");
    expect(byTitle(planQa(root, { changed: true }), "Story: Create item").status).toBe("stale");
  });

  it("supports branch fallback to defaultBranch and tracks unmapped changed files in git repos", () => {
    const root = makeTwoStoryProject();
    initGitRepo(root);

    const stories = discoverStories(root);
    const createStory = stories.find((s) => s.title === "Story: Create item")!;
    const fp = computeStoryFingerprint(root, createStory).fingerprint;

    // Record passing receipt on default branch `main`.
    recordQaReceipt(root, { storyId: createStory.id, fingerprint: fp, status: "pass", branch: "main" });

    // Looking up on a feature branch falls back to `main` receipt when fingerprint matches.
    const featurePlan = planQa(root, { changed: true, branch: "feat/new-ui" });
    const createEntry = featurePlan.stories.find((e) => e.story.id === createStory.id)!;
    expect(createEntry.status).toBe("cached");
    expect(createEntry.receipt?.branch).toBe("main");

    // Adding an untracked file without story citations appears in unmappedChangedFiles.
    writeFile(root, "src/orphan.ts", "export const orphan = 42;\n");
    expect(getChangedFiles(root)).toContain("src/orphan.ts");
    const withOrphan = planQa(root, { changed: true });
    expect(withOrphan.unmappedChangedFiles).toContain("src/orphan.ts");

    // Non-git directory returns empty changed files cleanly.
    const nonGit = makeProject({ "package.json": "{}" });
    expect(getChangedFiles(nonGit)).toEqual([]);
  });

  it("produces bit-for-bit identical fingerprints with shared QaFingerprintMemo vs standalone calls", () => {
    const root = makeTwoStoryProject();
    writeFile(root, "emulators/billing.ts", "export const ok = true;\n");
    writeFile(
      root,
      "emulators/manifest.json",
      JSON.stringify({ version: 1, entries: [{ service: "billing", files: ["emulators/billing.ts"], status: "unverified" }] }),
    );

    const stories = discoverStories(root);
    const memo = createQaFingerprintMemo();
    for (const story of stories) {
      const memoized = computeStoryFingerprint(root, story, { memo });
      const fresh = computeStoryFingerprint(root, story);
      expect(memoized).toEqual(fresh);
    }
    expect(memo.fileDigests.size).toBeGreaterThan(0);
    expect(memo.directImports.size).toBeGreaterThan(0);
    expect(memo.closures.size).toBeGreaterThan(0);
    expect(memo.emulators.size).toBe(1);
  });
});

describe("qa evidence probes, redaction, and story flow descriptors", () => {
  it("captures console errors, page errors, HTTP 5xx, overflow, ARIA, emulator requests, and redacts secrets", async () => {
    const root = makeProject({ "package.json": "{}" });

    // Start a tiny local HTTP server implementing `/__control/requests`.
    const server = http.createServer((req, res) => {
      if (req.url === "/__control/requests") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          requests: [
            {
              method: "POST",
              path: "/v1/charges",
              headers: { authorization: "Bearer sk_live_secret1234567890", "x-request-id": "req-1" },
              body: {
                apiKey: "raw_camel_api_key",
                accessToken: "raw_access_token",
                clientSecret: "raw_client_secret",
                privateKey: "-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBg\n-----END PRIVATE KEY-----",
                wsUrl: "wss://admin:ws_pass_123@stream.example.com/live?token=ws_tok_999#access_token=frag_tok",
                note: "Basic dXNlcjpwYXNzMTIz AKIAIOSFODNN7EXAMPLE github_pat_11ABCDEFGH012345678901 whsec_1234567890abcdef",
              },
            },
          ],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

    try {
      const listeners = new Map<string, Set<(...args: any[]) => void>>();
      const mockPage: QaPageLike = {
        url: () => "http://localhost:5173/dashboard?token=supersecret123&view=main",
        on(event, listener) {
          let set = listeners.get(event);
          if (!set) listeners.set(event, set = new Set());
          set.add(listener);
        },
        off(event, listener) {
          listeners.get(event)?.delete(listener);
        },
        evaluate<R>(script: string | ((...args: any[]) => R)): Promise<R> {
          expect(script).toBe(OVERFLOW_CHECK_SCRIPT);
          return Promise.resolve([{ kind: "element-overflow", selector: ".banner", overflowPx: 24 }] as R);
        },
        locator() {
          return {
            ariaSnapshot() {
              return Promise.resolve('- heading "Dashboard" [level=1]');
            },
          };
        },
      };

      const emit = (event: string, arg: unknown) => {
        for (const fn of listeners.get(event) ?? []) fn(arg);
      };

      const probes = attachQaProbes(mockPage);

      const consoleErr: QaConsoleMessageLike = {
        type: () => "error",
        text: () => "Auth failed with Bearer sk_test_abcdefghijklmno",
        location: () => ({ url: "http://localhost:5173/app.js", lineNumber: 12 }),
      };
      const consoleInfo: QaConsoleMessageLike = {
        type: () => "log",
        text: () => "benign log",
      };
      const failedRes: QaResponseLike = {
        url: () => "http://localhost:5173/api/items?api_key=my_secret_key",
        status: () => 500,
        statusText: () => "Internal Server Error",
        request: () => ({ method: () => "POST", resourceType: () => "fetch" }),
      };
      const okRes: QaResponseLike = {
        url: () => "http://localhost:5173/api/health",
        status: () => 200,
      };

      emit("console", consoleInfo);
      emit("console", consoleErr);
      emit("pageerror", new Error("Uncaught TypeError: boom"));
      emit("response", okRes);
      emit("response", failedRes);

      const bundle = await probes.collect({
        storyId: cite("spec/index.md", "Story: Create item"),
        checkOverflow: true,
        captureAriaSnapshot: true,
        emulatorOrigins: [origin],
      });

      expect(bundle.status).toBe("fail");
      expect(bundle.url).not.toContain("supersecret123");
      expect(bundle.url).toContain("token=[REDACTED]");
      expect(bundle.consoleErrors).toHaveLength(1);
      expect(bundle.consoleErrors[0].text).not.toContain("sk_test_abcdefghijklmno");
      expect(bundle.pageErrors).toHaveLength(1);
      expect(bundle.pageErrors[0]).toContain("Uncaught TypeError: boom");
      expect(bundle.failedRequests).toHaveLength(1);
      expect(bundle.failedRequests[0].status).toBe(500);
      expect(bundle.failedRequests[0].url).not.toContain("my_secret_key");
      expect(bundle.overflowFindings).toHaveLength(1);
      expect(bundle.ariaSnapshot).toContain('heading "Dashboard"');
      expect(bundle.emulatorRequests).toHaveLength(1);

      const written = writeEvidenceBundle(root, "../../escape/attempt", bundle);
      expect(written.evidenceDir.startsWith(path.join(path.resolve(root), ".cache", "qa", "evidence"))).toBe(true);
      expect(fs.existsSync(written.summaryPath)).toBe(true);
      const rawDisk = fs.readFileSync(written.summaryPath, "utf8");
      for (const secret of [
        "sk_live_secret1234567890",
        "sk_test_abcdefghijklmno",
        "supersecret123",
        "my_secret_key",
        "raw_camel_api_key",
        "raw_access_token",
        "raw_client_secret",
        "MIIBVQIBADANBg",
        "admin:ws_pass_123",
        "ws_tok_999",
        "frag_tok",
        "dXNlcjpwYXNzMTIz",
        "AKIAIOSFODNN7EXAMPLE",
        "github_pat_11ABCDEFGH012345678901",
        "whsec_1234567890abcdef",
      ]) {
        expect(rawDisk).not.toContain(secret);
      }
      expect(rawDisk).toContain("[REDACTED]");

      // Detach stops collecting further events.
      probes.detach();
      emit("pageerror", new Error("after detach"));
      expect(probes.pageErrors).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("validates defineStoryFlow descriptors", () => {
    const flow = defineStoryFlow({
      id: "create-item",
      title: "Create item end to end",
      stories: [cite("spec/index.md", "Story: Create item")],
      run: () => {},
    });
    expect(flow.id).toBe("create-item");
    expect(flow.stories).toEqual([cite("spec/index.md", "Story: Create item")]);

    expect(() => defineStoryFlow({
      id: "",
      title: "bad",
      stories: [cite("spec/index.md", "Story: Create item")],
      run: () => {},
    })).toThrow(/flow\.id/);
  });
});

async function invoke(args: string[], root: string) {
  let stdout = "";
  let stderr = "";
  const code = await runQaCommand(args, root, {
    stdout: (s) => { stdout += s; },
    stderr: (s) => { stderr += s; },
  });
  return { code, stdout, stderr };
}

describe("qa CLI commands", () => {

  it("supports plan, status, record, clean, and cached run with --json", async () => {
    const root = makeTwoStoryProject();

    // plan --json
    const planRes = await invoke(["plan", "--changed", "--json"], root);
    expect(planRes.code).toBe(0);
    const planJson = JSON.parse(planRes.stdout);
    expect(planJson.ok).toBe(true);
    expect(planJson.summary.total).toBe(3);
    expect(planJson.summary.new).toBe(2);
    expect(planJson.summary.uncovered).toBe(1);

    // status --json
    const statusRes = await invoke(["status", "--json"], root);
    expect(statusRes.code).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout);
    expect(statusJson.coverage).toEqual({ covered: 2, uncovered: 1, total: 3 });

    // record --story ... --status pass --json
    const recRes = await invoke(
      ["record", "--story", "Export report", "--status", "pass", "--note", "verified manually", "--json"],
      root,
    );
    expect(recRes.code).toBe(0);
    const recJson = JSON.parse(recRes.stdout);
    expect(recJson.receipt.status).toBe("pass");
    expect(recJson.receipt.note).toBe("verified manually");

    // run --changed --json runs Vitest on the two new stories and records pass receipts
    const firstRun = await invoke(["run", "--changed", "--json"], root);
    expect(firstRun.code).toBe(0);
    const firstJson = JSON.parse(firstRun.stdout);
    expect(firstJson.ok).toBe(true);
    expect(firstJson.skipped).toBe(false);
    expect(firstJson.ranTestFiles).toEqual(["test/create.test.ts", "test/delete.test.ts"]);
    expect(firstJson.recorded).toHaveLength(2);
    expect(firstJson.recorded.every((r: { status: string }) => r.status === "pass")).toBe(true);

    // Second run --changed --json skips Vitest completely because all stories are cached!
    const started = performance.now();
    const cachedRun = await invoke(["run", "--changed", "--json"], root);
    const elapsedMs = performance.now() - started;
    expect(cachedRun.code).toBe(0);
    const cachedJson = JSON.parse(cachedRun.stdout);
    expect(cachedJson.ok).toBe(true);
    expect(cachedJson.skipped).toBe(true);
    expect(cachedJson.ranTestFiles).toEqual([]);
    expect(elapsedMs).toBeLessThan(100);

    // --no-cache forces re-running even when cached
    const forcedRun = await invoke(["run", "--story", "Delete item", "--no-cache", "--json"], root);
    expect(forcedRun.code).toBe(0);
    const forcedJson = JSON.parse(forcedRun.stdout);
    expect(forcedJson.skipped).toBe(false);
    expect(forcedJson.ranTestFiles).toEqual(["test/delete.test.ts"]);

    // Break test/create.test.ts -> only Create item becomes stale, fails, and writes evidence bundle!
    writeFile(
      root,
      "test/create.test.ts",
      [
        `// ${cite("spec/index.md", "Story: Create item")}`,
        'import { describe, expect, it } from "vitest";',
        'import { createItem } from "../src/create.ts";',
        'describe("create item", () => {',
        '  it("fails intentionally", () => { expect(createItem("hi")).toBe("WRONG"); });',
        "});",
        "",
      ].join("\n"),
    );
    const failRun = await invoke(["run", "--changed", "--json"], root);
    expect(failRun.code).toBe(1);
    const failJson = JSON.parse(failRun.stdout);
    expect(failJson.ok).toBe(false);
    expect(failJson.ranTestFiles).toEqual(["test/create.test.ts"]);
    expect(failJson.evidence).toHaveLength(1);
    expect(fs.existsSync(failJson.evidence[0].summaryPath)).toBe(true);
    const receipts = readQaReceipts(root);
    const branch = Object.keys(receipts.branches)[0];
    expect(receipts.branches[branch][cite("spec/index.md", "Story: Create item")].status).toBe("fail");

    // --json errors emit structured { ok: false, error } to stdout
    const badFlag = await invoke(["plan", "--bogus", "--json"], root);
    expect(badFlag.code).toBe(1);
    expect(JSON.parse(badFlag.stdout)).toMatchObject({ ok: false, error: expect.stringContaining("--bogus") });

    const missingStory = await invoke(["record", "--story", "Nonexistent", "--status", "pass", "--json"], root);
    expect(missingStory.code).toBe(1);
    expect(JSON.parse(missingStory.stdout)).toMatchObject({ ok: false, error: expect.stringContaining("Nonexistent") });

    // clean --json removes .cache/qa
    const cleanRes = await invoke(["clean", "--json"], root);
    expect(cleanRes.code).toBe(0);
    const cleanJson = JSON.parse(cleanRes.stdout);
    expect(cleanJson.removed).toBe(true);
    expect(clearQaCache(root).removed).toBe(false);
  });

  it("supports --summary on plan and status and env branch fallback when .git/HEAD is absent", async () => {
    const root = makeTwoStoryProject();
    const prevRemote = process.env.VIBESTACK_REMOTE_BRANCH;
    const prevHead = process.env.GITHUB_HEAD_REF;
    const prevRef = process.env.GITHUB_REF_NAME;
    try {
      delete process.env.VIBESTACK_REMOTE_BRANCH;
      delete process.env.GITHUB_HEAD_REF;
      delete process.env.GITHUB_REF_NAME;
      expect(getCurrentBranch(root)).toBe("default");

      process.env.GITHUB_REF_NAME = "ci-ref-branch";
      expect(getCurrentBranch(root)).toBe("ci-ref-branch");

      process.env.GITHUB_HEAD_REF = "pr-head-branch";
      expect(getCurrentBranch(root)).toBe("pr-head-branch");

      process.env.VIBESTACK_REMOTE_BRANCH = "remote-box-branch";
      expect(getCurrentBranch(root)).toBe("remote-box-branch");

      const planSummary = await invoke(["plan", "--changed", "--summary", "--json"], root);
      expect(planSummary.code).toBe(0);
      const planJson = JSON.parse(planSummary.stdout);
      expect(planJson.ok).toBe(true);
      expect(planJson.branch).toBe("remote-box-branch");
      expect(planJson.stories).toBeUndefined();
      expect(planJson.summary).toMatchObject({ total: 3, new: 2, uncovered: 1, selected: 2 });
      expect(planJson.selectedStoryIds).toHaveLength(2);
      expect(planJson.selectedTestFiles).toEqual(["test/create.test.ts", "test/delete.test.ts"]);
      expect(Array.isArray(planJson.unmappedChangedFiles)).toBe(true);

      const statusSummary = await invoke(["status", "--summary", "--json"], root);
      expect(statusSummary.code).toBe(0);
      const statusJson = JSON.parse(statusSummary.stdout);
      expect(statusJson.ok).toBe(true);
      expect(statusJson.branch).toBe("remote-box-branch");
      expect(statusJson.stories).toBeUndefined();
      expect(statusJson.coverage).toEqual({ covered: 2, uncovered: 1, total: 3 });
      expect(statusJson.selectedStoryIds).toHaveLength(3);
    } finally {
      if (prevRemote === undefined) delete process.env.VIBESTACK_REMOTE_BRANCH;
      else process.env.VIBESTACK_REMOTE_BRANCH = prevRemote;
      if (prevHead === undefined) delete process.env.GITHUB_HEAD_REF;
      else process.env.GITHUB_HEAD_REF = prevHead;
      if (prevRef === undefined) delete process.env.GITHUB_REF_NAME;
      else process.env.GITHUB_REF_NAME = prevRef;
    }
  });

  it("supports --changed --no-cache without expanding to untouched cached stories, plus --summary, --flag=value, and --note values starting with --", async () => {
    const root = makeTwoStoryProject();
    initGitRepo(root);

    // Run once to cache both stories.
    const first = await invoke(["run", "--changed", "--json"], root);
    expect(first.code).toBe(0);

    // Edit ONLY src/create.ts and re-cache it on disk (simulating a story whose files are changed in git AND already cached).
    writeFile(
      root,
      "src/create.ts",
      `// ${cite("spec/index.md", "Story: Create item")}\nimport { normalizeTitle } from "./helpers/format.js";\nexport const createItem = (title: string) => normalizeTitle(title).trim();\n`,
    );
    const second = await invoke(["run", "--changed", "--summary", "--json"], root);
    expect(second.code).toBe(0);
    const secondJson = JSON.parse(second.stdout);
    expect(secondJson.ranTestFiles).toEqual(["test/create.test.ts"]);
    expect(secondJson.plan.stories).toBeUndefined();
    expect(secondJson.plan.selectedStoryIds).toEqual([cite("spec/index.md", "Story: Create item")]);

    // Now BOTH stories are cached, while only src/create.ts is modified in git.
    // `--changed --no-cache` must re-run ONLY Create item, NOT untouched Delete item!
    const rerun = await invoke(["run", "--changed", "--no-cache", "--summary", "--json"], root);
    expect(rerun.code).toBe(0);
    const rerunJson = JSON.parse(rerun.stdout);
    expect(rerunJson.skipped).toBe(false);
    expect(rerunJson.ranTestFiles).toEqual(["test/create.test.ts"]);
    expect(rerunJson.plan.stories).toBeUndefined();

    // `--flag=value` syntax and `--note "--foo"` values starting with `--` work cleanly.
    const rec = await invoke(["record", "--story=Export report", "--status=pass", "--note", "--verified-by-qa", "--json"], root);
    expect(rec.code).toBe(0);
    const recJson = JSON.parse(rec.stdout);
    expect(recJson.receipt.note).toBe("--verified-by-qa");
  });

  it("never false-passes when Vitest skips a *.browser.test.* or unmatched file, and partitions browser tests", async () => {
    const root = makeProject({
      "package.json": JSON.stringify({ name: "browser-partition-fixture", type: "module" }, null, 2),
      "vitest.config.ts": [
        'import { defineConfig } from "vitest/config";',
        "export default defineConfig({",
        "  test: {",
        "    passWithNoTests: true,",
        '    include: ["test/**/*.test.ts"],',
        '    exclude: ["test/**/*.browser.test.ts"],',
        "  },",
        "});",
        "",
      ].join("\n"),
      "spec/index.md": [
        "# Browser Test Fixture",
        "",
        "## Story: Render widget",
        "",
        "Widget renders in browser.",
        "",
      ].join("\n"),
      "test/widget.browser.test.ts": [
        `// ${cite("spec/index.md", "Story: Render widget")}`,
        'import { expect, it } from "vitest";',
        'it("renders", () => { expect(true).toBe(true); });',
        "",
      ].join("\n"),
    });

    // Because vitest.config.ts excludes *.browser.test.ts and sets passWithNoTests: true,
    // Vitest exits 0 with 0 executed tests. qa run MUST fail instead of false-passing!
    const res = await invoke(["run", "--all", "--json"], root);
    expect(res.code).toBe(1);
    const json = JSON.parse(res.stdout);
    expect(json.ok).toBe(false);
    expect(json.recorded).toHaveLength(1);
    expect(json.recorded[0].status).toBe("fail");
    expect(json.recorded[0].note).toContain("test file was not executed by Vitest");
    expect(json.evidence).toHaveLength(1);
  });

  it("uses surgical Vitest -t filtering for block-cited stories and falls back safely for file-level citations", async () => {
    const root = makeProject({
      "package.json": JSON.stringify({ name: "surgical-fixture", type: "module" }, null, 2),
      "spec/index.md": [
        "# Multi-story file",
        "",
        "## Story: Alpha flow",
        "",
        "Alpha works.",
        "",
        "## Story: Beta flow",
        "",
        "Beta works.",
        "",
      ].join("\n"),
      "test/flows.test.ts": [
        'import { describe, expect, it } from "vitest";',
        "",
        `// ${cite("spec/index.md", "Story: Alpha flow")}`,
        'describe("alpha flow", () => {',
        '  it("passes alpha", () => { expect(1 + 1).toBe(2); });',
        "});",
        "",
        `// ${cite("spec/index.md", "Story: Beta flow")}`,
        'describe("beta flow", () => {',
        '  it("fails beta intentionally", () => { expect(1).toBe(2); });',
        "});",
        "",
      ].join("\n"),
    });

    const stories = discoverStories(root);
    const alpha = stories.find((s) => s.title === "Story: Alpha flow")!;
    const filter = resolveSurgicalTestFilter(path.join(root, "test/flows.test.ts"), [alpha]);
    expect(filter?.pattern).toBe("^alpha flow(?:\\s|$)");

    // Running ONLY Alpha flow passes even though Beta flow in the same file fails!
    const alphaRun = await invoke(["run", "--story", "Alpha flow", "--json"], root);
    expect(alphaRun.code).toBe(0);
    const alphaJson = JSON.parse(alphaRun.stdout);
    expect(alphaJson.ok).toBe(true);
    expect(alphaJson.recorded).toHaveLength(1);
    expect(alphaJson.recorded[0].status).toBe("pass");

    // Adding a file-level citation above imports disables surgical filtering safely.
    const fileLevelRoot = makeTwoStoryProject();
    const createStory = discoverStories(fileLevelRoot).find((s) => s.title === "Story: Create item")!;
    expect(resolveSurgicalTestFilter(path.join(fileLevelRoot, "test/create.test.ts"), [createStory])).toBeUndefined();
  });
});

describe("qa disk index, branch detection, workspace imports, and evidence edge cases", () => {
  it("persists .cache/qa/index.json, serves settled hits, invalidates on edit, and supports batched recordQaReceipts", () => {
    const root = makeTwoStoryProject();
    const firstPlan = planQa(root, { changed: true });
    const indexFile = path.join(root, QA_INDEX_FILE);
    expect(fs.existsSync(indexFile)).toBe(true);

    // Simulate settled timestamps so the next planQa hits the disk index without waiting 3s.
    const rawIndex = JSON.parse(fs.readFileSync(indexFile, "utf8")) as {
      version: number;
      specIndex?: { configStamps: Record<string, string>; specStamps: Record<string, string> };
      files: Record<string, { settled: boolean }>;
    };
    expect(rawIndex.version).toBe(QA_INDEX_VERSION);
    expect(Object.keys(rawIndex.files).length).toBeGreaterThan(0);
    for (const entry of Object.values(rawIndex.files)) entry.settled = true;
    if (rawIndex.specIndex) {
      for (const [k, v] of Object.entries(rawIndex.specIndex.configStamps)) {
        rawIndex.specIndex.configStamps[k] = v.replace(/^unsettled:/, "");
      }
      for (const [k, v] of Object.entries(rawIndex.specIndex.specStamps)) {
        rawIndex.specIndex.specStamps[k] = v.replace(/^unsettled:/, "");
      }
    }
    fs.writeFileSync(indexFile, JSON.stringify(rawIndex));

    const secondPlan = planQa(root, { changed: true });
    expect(secondPlan.stories.map((s) => [s.story.id, s.fingerprint])).toEqual(
      firstPlan.stories.map((s) => [s.story.id, s.fingerprint]),
    );

    // Batch-record all receipts in a single call.
    const batchRecorded = recordQaReceipts(
      root,
      secondPlan.selectedStories.map((e) => ({
        storyId: e.story.id,
        fingerprint: e.fingerprint,
        status: "pass" as const,
        testFiles: e.story.testFiles,
      })),
    );
    expect(batchRecorded).toHaveLength(2);
    expect(planQa(root, { changed: true }).selectedStories).toEqual([]);

    // Editing a file invalidates its stat stamp and changes the story fingerprint immediately.
    writeFile(root, "src/helpers/format.ts", "export const normalizeTitle = (s: string) => s.trim().toLowerCase();\n");
    const afterEdit = planQa(root, { changed: true });
    expect(afterEdit.stories.find((e) => e.story.title === "Story: Create item")!.status).toBe("stale");
    expect(afterEdit.stories.find((e) => e.story.title === "Story: Delete item")!.status).toBe("cached");
  });

  it("detects develop as defaultBranch, auto-detects GITHUB_BASE_REF, and warns on missing --base ref", () => {
    const root = makeTwoStoryProject();
    const run = (args: string[]) => {
      const res = spawnSync("git", args, { cwd: root, encoding: "utf8" });
      if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
    };
    run(["init", "-b", "develop"]);
    run(["config", "user.email", "qa-test@example.com"]);
    run(["config", "user.name", "QA Test"]);
    run(["add", "-A"]);
    run(["commit", "-m", "initial on develop"]);
    run(["checkout", "-b", "feat/work"]);
    writeFile(root, "src/create.ts", `// ${cite("spec/index.md", "Story: Create item")}\nexport const createItem = (t: string) => t.trim();\n`);
    run(["add", "-A"]);
    run(["commit", "-m", "edit create"]);

    expect(getDefaultBranch(root)).toBe("develop");

    // Explicit invalid --base ref produces a clear warning instead of failing silently.
    const badBasePlan = planQa(root, { changed: true, base: "refs/heads/nonexistent-branch" });
    expect(badBasePlan.warnings.some((w) => w.includes("nonexistent-branch"))).toBe(true);

    // Auto-detects GITHUB_BASE_REF in CI when --base is omitted.
    const prevBaseRef = process.env.GITHUB_BASE_REF;
    try {
      process.env.GITHUB_BASE_REF = "develop";
      const ciPlan = planQa(root, { changed: true });
      expect(ciPlan.warnings).toEqual([]);
      expect(ciPlan.changedFiles).toContain("src/create.ts");
    } finally {
      if (prevBaseRef === undefined) delete process.env.GITHUB_BASE_REF;
      else process.env.GITHUB_BASE_REF = prevBaseRef;
    }
  });

  it("tracks workspace package imports and owning config files in story fingerprints", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ name: "ws-root", private: true }, null, 2),
      "pnpm-workspace.yaml": "packages:\n  - apps/*\n  - packages/*\n",
      "spec/app/index.md": "# App\n\n## Story: Format greeting\n\nUses shared formatter.\n",
      "packages/shared/package.json": JSON.stringify({
        name: "@repo/shared",
        type: "module",
        exports: { ".": "./src/index.ts" },
      }, null, 2),
      "packages/shared/src/index.ts": 'export const format = (s: string) => `Hello, ${s}!`;\n',
      "apps/app/package.json": JSON.stringify({
        name: "@repo/app",
        type: "module",
        dependencies: { "@repo/shared": "workspace:*" },
      }, null, 2),
      "apps/app/src/greet.ts": `// ${cite("spec/app/index.md", "Story: Format greeting")}\nimport { format } from "@repo/shared";\nexport const greet = (n: string) => format(n);\n`,
      "apps/app/test/greet.test.ts": `// ${cite("spec/app/index.md", "Story: Format greeting")}\nexport const ok = true;\n`,
    });

    const plan1 = planQa(root, { all: true });
    const entry1 = plan1.stories[0];
    expect(entry1.closureFiles).toContain("packages/shared/src/index.ts");
    expect(entry1.trackedFiles).toContain("apps/app/package.json");
    recordQaReceipt(root, { storyId: entry1.story.id, fingerprint: entry1.fingerprint, status: "pass" });
    expect(planQa(root, { changed: true }).selectedStories).toEqual([]);

    // Editing workspace package source invalidates the citing app story!
    writeFile(root, "packages/shared/src/index.ts", 'export const format = (s: string) => `Hi, ${s}!`;\n');
    const plan2 = planQa(root, { changed: true });
    expect(plan2.stories[0].status).toBe("stale");
    recordQaReceipt(root, { storyId: plan2.stories[0].story.id, fingerprint: plan2.stories[0].fingerprint, status: "pass" });

    // Editing owning package.json invalidates the story too!
    writeFile(
      root,
      "apps/app/package.json",
      JSON.stringify({ name: "@repo/app", type: "module", version: "1.0.1", dependencies: { "@repo/shared": "workspace:*" } }, null, 2),
    );
    expect(planQa(root, { changed: true }).stories[0].status).toBe("stale");
  });

  it("caps long evidence slugs, resets /g ignore patterns, and passes emulatorNamespace", async () => {
    const root = makeProject({ "package.json": "{}" });
    const seenRequests: Array<{ url: string; nsHeader: string | undefined }> = [];
    const server = http.createServer((req, res) => {
      seenRequests.push({
        url: req.url ?? "",
        nsHeader: typeof req.headers["x-vibestack-namespace"] === "string" ? req.headers["x-vibestack-namespace"] : undefined,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ requests: [] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const origin = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

    try {
      const listeners = new Map<string, Set<(...args: any[]) => void>>();
      const page: QaPageLike = {
        on(event, listener) {
          let set = listeners.get(event);
          if (!set) listeners.set(event, set = new Set());
          set.add(listener);
        },
      };
      const probes = attachQaProbes(page, {
        ignoreConsolePatterns: [/expected-noise/g],
        ignoreUrlPatterns: [/\/health/g],
      });
      // Emit matching error twice to verify global /g regex lastIndex is reset on every call!
      for (let i = 0; i < 3; i++) {
        for (const fn of listeners.get("console") ?? []) {
          fn({ type: () => "error", text: () => "expected-noise happened" });
        }
        for (const fn of listeners.get("response") ?? []) {
          fn({ url: () => "http://localhost:5173/health", status: () => 503 });
        }
      }
      expect(probes.consoleErrors).toHaveLength(0);
      expect(probes.failedRequests).toHaveLength(0);

      const bundle = await probes.collect({
        storyId: "long-slug-story",
        emulatorOrigins: [origin],
        emulatorNamespace: "test-ns-42",
      });
      expect(seenRequests).toEqual([
        { url: "/__control/requests?namespace=test-ns-42", nsHeader: "test-ns-42" },
      ]);

      const longSlug = "story-".repeat(40);
      const written = writeEvidenceBundle(root, longSlug, bundle);
      expect(path.basename(written.evidenceDir).length).toBeLessThanOrEqual(96);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("qa audit hardening regressions", () => {

  it("anchors leaf and describe surgical filters, parses AST blocks, and falls back on dynamic titles", async () => {
    const root = makeProject({
      "package.json": JSON.stringify({ name: "surgical-anchors", type: "module" }, null, 2),
      "spec/index.md": [
        "# Auth",
        "",
        "## Story: Login",
        "",
        "User logs in.",
        "",
        "## Story: Login error",
        "",
        "Login rejects bad credentials.",
        "",
      ].join("\n"),
      "test/auth.test.ts": [
        'import { expect, it } from "vitest";',
        "",
        `// ${cite("spec/index.md", "Story: Login")}`,
        "it(",
        '  "login",',
        "  () => {",
        "    /* block comment with } brace */",
        "    const tpl = `line1 {",
        "      line2`;",
        "    const re = /\\{foo\\}/;",
        '    expect(tpl.length > 0 && re.test("{foo}")).toBe(true);',
        "  },",
        ");",
        "",
        `// ${cite("spec/index.md", "Story: Login error")}`,
        'it("login error", () => { expect(1).toBe(2); });',
        "",
      ].join("\n"),
    });

    const stories = discoverStories(root);
    const loginStory = stories.find((s) => s.title === "Story: Login")!;
    const filter = resolveSurgicalTestFilter(path.join(root, "test/auth.test.ts"), [loginStory]);
    expect(filter?.pattern).toBe("^login$");

    const runRes = await invoke(["run", "--story", "Story: Login", "--json"], root);
    expect(runRes.code).toBe(0);
    const runJson = JSON.parse(runRes.stdout);
    expect(runJson.ok).toBe(true);
    expect(runJson.recorded).toHaveLength(1);
    expect(runJson.recorded[0].status).toBe("pass");

    for (const dynamicBody of [
      `const titleVar = "login";\n// ${cite("spec/index.md", "Story: Login")}\nit(titleVar, () => { expect(1).toBe(1); });\nit("other", () => { expect(1).toBe(1); });\n`,
      `// ${cite("spec/index.md", "Story: Login")}\nit(\`login\`, () => { expect(1).toBe(1); });\nit("other", () => { expect(1).toBe(1); });\n`,
      `// ${cite("spec/index.md", "Story: Login")}\nit.each([1, 2])("login %s", () => { expect(1).toBe(1); });\nit("other", () => { expect(1).toBe(1); });\n`,
      `// ${cite("spec/index.md", "Story: Login")}\nit.for([1, 2])("login %s", () => { expect(1).toBe(1); });\nit("other", () => { expect(1).toBe(1); });\n`,
    ]) {
      writeFile(root, "test/dynamic.test.ts", `import { expect, it } from "vitest";\n${dynamicBody}`);
      expect(resolveSurgicalTestFilter(path.join(root, "test/dynamic.test.ts"), [loginStory])).toBeUndefined();
    }
  });

  it("never records skipped tests as pass in full-file or surgical mode, and fails on non-zero exit / unhandled rejection", async () => {
    const skippedRoot = makeProject({
      "package.json": JSON.stringify({ name: "skipped-fixture", type: "module" }, null, 2),
      "spec/index.md": [
        "# Skipped",
        "",
        "## Story: Only skipped",
        "",
        "Skipped full file.",
        "",
        "## Story: Surgical skipped",
        "",
        "Skipped inside shared file.",
        "",
        "## Story: Surgical active",
        "",
        "Passes inside shared file.",
        "",
      ].join("\n"),
      "test/only-skipped.test.ts": [
        `// ${cite("spec/index.md", "Story: Only skipped")}`,
        'import { expect, it } from "vitest";',
        'it.skip("skipped test", () => { expect(true).toBe(true); });',
        "",
      ].join("\n"),
      "test/shared.test.ts": [
        'import { expect, it } from "vitest";',
        "",
        `// ${cite("spec/index.md", "Story: Surgical skipped")}`,
        'it.skip("surgical skipped", () => { expect(true).toBe(true); });',
        "",
        `// ${cite("spec/index.md", "Story: Surgical active")}`,
        'it("surgical active", () => { expect(true).toBe(true); });',
        "",
      ].join("\n"),
    });

    const fullSkipped = await invoke(["run", "--story", "Only skipped", "--json"], skippedRoot);
    expect(fullSkipped.code).toBe(1);
    const fullJson = JSON.parse(fullSkipped.stdout);
    expect(fullJson.ok).toBe(false);
    expect(fullJson.recorded[0].status).toBe("fail");

    const surgicalSkipped = await invoke(["run", "--story", "Surgical skipped", "--json"], skippedRoot);
    expect(surgicalSkipped.code).toBe(1);
    const surgicalJson = JSON.parse(surgicalSkipped.stdout);
    expect(surgicalJson.ok).toBe(false);
    expect(surgicalJson.recorded[0].status).toBe("fail");

    const rejectionRoot = makeProject({
      "package.json": JSON.stringify({ name: "rejection-fixture", type: "module" }, null, 2),
      "spec/index.md": "# Unhandled\n\n## Story: Crash after pass\n\nUnhandled rejection.\n",
      "test/unhandled.test.ts": [
        `// ${cite("spec/index.md", "Story: Crash after pass")}`,
        'import { expect, it } from "vitest";',
        'it("passes then rejects", async () => {',
        '  setTimeout(() => { void Promise.reject(new Error("unhandled_boom")); }, 10);',
        '  await new Promise((r) => setTimeout(r, 30));',
        "  expect(true).toBe(true);",
        "});",
        "",
      ].join("\n"),
    });

    const rejRes = await invoke(["run", "--all", "--json"], rejectionRoot);
    expect(rejRes.code).toBe(1);
    const rejJson = JSON.parse(rejRes.stdout);
    expect(rejJson.ok).toBe(false);
    expect(rejJson.recorded[0].status).toBe("fail");
  });

  it("blocks emulator manifest path traversal, respects --all and --story cache, and handles prototype keys and unique slugs", async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-qa-trav-"));
    tempDirs.push(parent);
    const outsideFile = path.join(parent, "outside.ts");
    fs.writeFileSync(outsideFile, "export const secret = 1;\n", "utf8");

    const root = path.join(parent, "repo");
    writeFile(root, "package.json", JSON.stringify({ name: "trav-fixture", type: "module" }, null, 2));
    writeFile(
      root,
      "spec/index.md",
      [
        "# Slugs",
        "",
        "## Story: Foo",
        "",
        "First foo.",
        "",
        "## Story: Foo!",
        "",
        "Second foo.",
        "",
        "## Story: Foo 2",
        "",
        "Third foo.",
        "",
      ].join("\n"),
    );
    writeFile(root, "test/foo.test.ts", `// ${cite("spec/index.md", "Story: Foo")}\nimport { expect, it } from "vitest";\nit("ok", () => { expect(1).toBe(1); });\n`);
    writeFile(root, "emulators/ok.ts", "export const ok = 1;\n");
    fs.symlinkSync(outsideFile, path.join(root, "emulators/escape-link.ts"));
    writeFile(
      root,
      "emulators/manifest.json",
      JSON.stringify({
        version: 1,
        entries: [
          {
            service: "evil",
            files: ["emulators/ok.ts", "emulators/../../outside.ts", "..", "emulators/escape-link.ts"],
            status: "unverified",
          },
        ],
      }),
    );

    const stories = discoverStories(root);
    expect(new Set(stories.map((s) => s.slug)).size).toBe(3);

    const fooStory = stories.find((s) => s.title === "Story: Foo")!;
    const fp1 = computeStoryFingerprint(root, fooStory);
    expect(fp1.emulatorFiles).toEqual(["emulators/manifest.json", "emulators/ok.ts"]);
    fs.writeFileSync(outsideFile, "export const secret = 2;\n", "utf8");
    const fp2 = computeStoryFingerprint(root, fooStory);
    expect(fp2.fingerprint).toBe(fp1.fingerprint);

    // Prototype-named branches and cache respect for --all / --story
    for (const branch of ["constructor", "toString", "__proto__"]) {
      recordQaReceipt(root, {
        storyId: fooStory.id,
        fingerprint: fp1.fingerprint,
        status: "pass",
        branch,
      });
      const stored = readQaReceipts(root);
      expect(Object.hasOwn(stored.branches, branch)).toBe(true);
      expect(stored.branches[branch][fooStory.id].status).toBe("pass");
      expect(planQa(root, { story: "Story: Foo", branch }).selectedStories).toEqual([]);
      expect(planQa(root, { story: "Story: Foo", branch, noCache: true }).selectedStories).toHaveLength(1);
    }

    const cachedAll = await invoke(["run", "--all", "--branch", "constructor", "--json"], root);
    expect(cachedAll.code).toBe(0);
    expect(JSON.parse(cachedAll.stdout).skipped).toBe(true);

    const cachedStory = await invoke(["run", "--story", "Story: Foo", "--branch", "constructor", "--json"], root);
    expect(cachedStory.code).toBe(0);
    expect(JSON.parse(cachedStory.stdout).skipped).toBe(true);
  });

  it("supports custom workspace dirs, pnpm-workspace.yaml sections/exclusions, and preserves unsettled disk index metadata", async () => {
    const root = makeProject({
      "package.json": JSON.stringify({ name: "custom-ws", private: true }, null, 2),
      "pnpm-workspace.yaml": [
        "packages:",
        "  - 'services/*'",
        "  - '!services/excluded'",
        "onlyBuiltDependencies:",
        "  - esbuild",
        "",
      ].join("\n"),
      "spec/index.md": "# Services\n\n## Story: Service health\n\nHealth endpoint works.\n",
      "services/api/package.json": JSON.stringify({ name: "@repo/api", type: "module" }, null, 2),
      "services/api/vitest.config.ts": 'export default { test: { env: { CUSTOM_SERVICE_CFG: "yes" } } };\n',
      "services/api/src/health.ts": `// ${cite("spec/index.md", "Story: Service health")}\nexport const ok = true;\n`,
      "services/api/test/health.test.ts": [
        `// ${cite("spec/index.md", "Story: Service health")}`,
        'import { expect, it } from "vitest";',
        'it("uses custom service vitest config", () => { expect(process.env.CUSTOM_SERVICE_CFG).toBe("yes"); });',
        "",
      ].join("\n"),
      "services/excluded/package.json": JSON.stringify({ name: "@repo/excluded", type: "module" }, null, 2),
      "services/excluded/src/ignored.ts": `// ${cite("spec/index.md", "Story: Service health")}\nexport const ignored = true;\n`,
    });

    const stories = discoverStories(root);
    expect(stories[0].srcFiles).toEqual(["services/api/src/health.ts"]);
    expect(stories[0].testFiles).toEqual(["services/api/test/health.test.ts"]);

    const runRes = await invoke(["run", "--all", "--json"], root);
    expect(runRes.code).toBe(0);
    expect(JSON.parse(runRes.stdout).ok).toBe(true);

    // Unsettled disk index entry preserves citations/directImports across readCachedFileBuffer
    planQa(root, { changed: true });
    const indexFile = path.join(root, QA_INDEX_FILE);
    const before = JSON.parse(fs.readFileSync(indexFile, "utf8")) as {
      files: Record<string, { citations?: unknown[]; directImports?: string[] }>;
    };
    expect(before.files["services/api/src/health.ts"]?.citations).toBeDefined();
    planQa(root, { changed: true });
    const after = JSON.parse(fs.readFileSync(indexFile, "utf8")) as {
      files: Record<string, { citations?: unknown[]; directImports?: string[] }>;
    };
    expect(after.files["services/api/src/health.ts"]?.citations).toBeDefined();
  });

  it("redacts all fields returned by probes.collect(), omits screenshotPath on failure, and memoizes overflow scroller checks", async () => {
    const pageWithoutScreenshot: QaPageLike = {
      on() {},
      evaluate<R>() {
        return Promise.resolve([
          { kind: "element-overflow", selector: ".box", text: "Bearer sk_live_overflowsecret123", overflowPx: 12 },
        ] as R);
      },
      locator() {
        return {
          ariaSnapshot() {
            return Promise.resolve('- text "key=AIzaSyD-1234567890abcdef1234567890"');
          },
        };
      },
    };

    const probes1 = attachQaProbes(pageWithoutScreenshot, {
      fetchImpl: () => Promise.reject(new Error("connect failed Bearer sk_live_emuerrsecret123")),
    });
    const bundle1 = await probes1.collect({
      storyId: "redact-collect",
      checkOverflow: true,
      captureAriaSnapshot: true,
      screenshotPath: "/tmp/should-not-appear.png",
      emulatorOrigins: ["http://127.0.0.1:1"],
      notes: ["note with ghp_1234567890abcdef1234567890abcdef"],
    });
    const serialized = JSON.stringify(bundle1);
    expect(serialized).not.toContain("sk_live_overflowsecret123");
    expect(serialized).not.toContain("AIzaSyD-1234567890abcdef1234567890");
    expect(serialized).not.toContain("sk_live_emuerrsecret123");
    expect(serialized).not.toContain("ghp_1234567890abcdef1234567890abcdef");
    expect(bundle1.screenshotPath).toBeUndefined();

    const failingScreenshotPage: QaPageLike = {
      on() {},
      screenshot() {
        return Promise.reject(new Error("disk full sk_live_shotsecret1234"));
      },
    };
    const probes2 = attachQaProbes(failingScreenshotPage);
    const bundle2 = await probes2.collect({ screenshotPath: "/tmp/fail.png" });
    expect(bundle2.screenshotPath).toBeUndefined();
    expect(JSON.stringify(bundle2)).not.toContain("sk_live_shotsecret1234");

    const okScreenshotPage: QaPageLike = {
      on() {},
      screenshot() {
        return Promise.resolve();
      },
    };
    const probes3 = attachQaProbes(okScreenshotPage);
    const bundle3 = await probes3.collect({ screenshotPath: "/tmp/ok.png" });
    expect(bundle3.screenshotPath).toBe("/tmp/ok.png");
    expect(OVERFLOW_CHECK_SCRIPT).toContain("new WeakMap()");
  });

  it("discovers nearest subdirectory vitest.config.ts (e.g. deploy/vitest.config.ts) and batches it with -c", async () => {
    const root = makeProject({
      "package.json": JSON.stringify({ name: "qa-subdir-cfg", type: "module" }, null, 2),
      "spec/index.md": "# Deployable App\n\n## Story: Survive restart\n\nState persists across restarts.\n",
      "vitest.config.ts": 'export default { test: { include: ["test/**/*.test.ts"], env: { CFG_SCOPE: "root" } } };\n',
      "test/app.test.ts": [
        `// ${cite("spec/index.md", "Story: Survive restart")}`,
        'import { expect, it } from "vitest";',
        'it("runs root test under root config", () => { expect(process.env.CFG_SCOPE).toBe("root"); });',
        "",
      ].join("\n"),
      "deploy/vitest.config.ts": 'export default { root: import.meta.dirname, test: { include: ["worker.test.ts"], env: { CFG_SCOPE: "deploy" } } };\n',
      "deploy/worker.test.ts": [
        `// ${cite("spec/index.md", "Story: Survive restart")}`,
        'import { expect, it } from "vitest";',
        'it("runs deploy test under deploy/vitest.config.ts", () => { expect(process.env.CFG_SCOPE).toBe("deploy"); });',
        "",
      ].join("\n"),
    });

    const cold = await invoke(["run", "--all", "--json"], root);
    expect(cold.code).toBe(0);
    const coldPayload = JSON.parse(cold.stdout) as {
      ok: boolean;
      ranTestFiles: string[];
      recorded: Array<{ storyId: string; status: string; testFiles: string[] }>;
    };
    expect(coldPayload.ok).toBe(true);
    expect(coldPayload.ranTestFiles).toEqual(["deploy/worker.test.ts", "test/app.test.ts"]);
    expect(coldPayload.recorded).toHaveLength(1);
    expect(coldPayload.recorded[0]?.status).toBe("pass");
    expect(coldPayload.recorded[0]?.testFiles).toEqual(["deploy/worker.test.ts", "test/app.test.ts"]);

    const warm = await invoke(["run", "--changed", "--json"], root);
    expect(warm.code).toBe(0);
    const warmPayload = JSON.parse(warm.stdout) as { ok: boolean; skipped: boolean; ranTestFiles: string[] };
    expect(warmPayload.ok).toBe(true);
    expect(warmPayload.skipped).toBe(true);
    expect(warmPayload.ranTestFiles).toEqual([]);
  });
});
