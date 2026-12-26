import { readSpecs } from "../../parse.ts";
import { citationLookup } from "../../review.ts";
import { danglingCitations, fileCitationSpans } from "../../util.ts";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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

function settleQaIndex(root: string): void {
  const file = path.join(root, QA_INDEX_FILE);
  const index = JSON.parse(fs.readFileSync(file, "utf8")) as { files: Record<string, { settled: boolean }> };
  for (const entry of Object.values(index.files)) entry.settled = true;
  fs.writeFileSync(file, JSON.stringify(index));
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

  it("supports monorepo owner packages under apps/<area>", async () => {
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
      "apps/app/test/greet.test.ts": [
        "// " + cite("spec/app/index.md", "Story: Greet visitor"),
        'import { execFileSync } from "node:child_process";',
        'import { expect, it } from "vitest";',
        'import { greet } from "../src/greet.ts";',
        'it("greets Ada", () => expect(greet(execFileSync("qa-owner-node", ["-p", "process.argv[1]", "Ada"], { encoding: "utf8" }).trim())).toBe("Hi Ada"));',
      ].join("\n"),
    });

    const executable = path.join(root, "apps/app/node_modules/.bin/qa-owner-node");
    fs.mkdirSync(path.dirname(executable), { recursive: true });
    if (process.platform === "win32") fs.copyFileSync(process.execPath, executable + ".exe");
    else fs.symlinkSync(process.execPath, executable);
    const stories = discoverStories(root);
    expect(stories).toHaveLength(1);
    expect(stories[0].owner).toBe("apps/app");
    expect(stories[0].srcFiles).toEqual(["apps/app/src/greet.ts"]);
    expect(stories[0].testFiles).toEqual(["apps/app/test/greet.test.ts"]);
    expect(stories[0].coverage).toBe("covered");
    const inherited = (process.env.PATH ?? "").split(path.delimiter).filter(path.isAbsolute).join(path.delimiter);
    vi.stubEnv("PATH", inherited);
    try {
      const run = await invoke(["run", "--story", "Greet visitor", "--json"], root);
      expect(run.code, run.stdout + run.stderr).toBe(0);
      expect(JSON.parse(run.stdout).recorded[0].status).toBe("pass");
      expect(process.env.PATH).toBe(inherited);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("qa caching and surgical invalidation", () => {
  it("tracks the matching companion driver and replay without counting them as shell journeys", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ specCompanions: { kit: ["packages/client"] } }),
      "packages/kit/package.json": '{"name":"kit"}',
      "packages/client/package.json": '{"name":"client"}',
      "spec/kit/index.md": "# Kit\n\n## Story: Read a note\n\nRead it.\n",
      "packages/client/test/drivers/kit.ts": '// spec/kit/index.md, "Story: Read a note"',
      "packages/client/test/traces/kit.notes.jsonl": "{}\n",
    });
    const [story] = discoverStories(root);
    expect(story.driverFiles).toEqual(["packages/client/test/drivers/kit.ts"]);
    expect(story.traceFiles).toEqual(["packages/client/test/traces/kit.notes.jsonl"]);
    expect(story.journeyFiles).toEqual([]);
    expect(story.srcFiles).toEqual([]);
  });

  it("invalidates a linked journey when a loaded prototype script or stylesheet changes", () => {
    const root = makeTwoStoryProject();
    writeFile(root, "prototype/index.html", [
      '<link href="./theme.css?v=3" rel="stylesheet">',
      '<script src="app.js#bundle"></script>',
      '<script src="https://example.org/remote.js"></script>',
      '<button data-story=\'spec/index.md, "Story: Create item"\'>Create</button>',
    ].join("\n"));
    writeFile(root, "prototype/theme.css", "body { color: navy }");
    writeFile(root, "prototype/app.js", 'import "./input.js";');
    writeFile(root, "prototype/input.js", "export const initial = 1;");
    const entry = () => planQa(root).stories.find((s) => s.story.title === "Story: Create item")!;
    for (const file of ["prototype/theme.css", "prototype/app.js", "prototype/input.js"]) {
      const before = entry();
      expect(before.trackedFiles).toContain(file);
      fs.appendFileSync(path.join(root, file), "\n");
      expect(entry().fingerprint).not.toBe(before.fingerprint);
    }
  });

  it("follows a deep cyclic dependency and tracks conformance files without treating a driver as a journey", () => {
    const root = makeTwoStoryProject();
    for (let n = 0; n < 7; n++) {
      writeFile(root, "src/helpers/" + (n ? n : "format") + ".ts", 'import "./' + (n === 6 ? 1 : n + 1) + '.ts";\n');
    }
    const driver = "test/drivers/index.ts";
    const saved = "test/traces/index.extra.jsonl";
    writeFile(root, driver, 'export const driver = {};\n');
    writeFile(root, saved, "{}\n");
    const entry = () => planQa(root).stories.find((s) => s.story.title === "Story: Create item")!;
    const first = entry();
    expect(first.story.driverFiles).toEqual([driver]);
    expect(first.story.traceFiles).toEqual([saved]);
    expect(first.story.journeyFiles).toEqual(["test/create.test.ts"]);
    expect(first.trackedFiles).toEqual(expect.arrayContaining([driver, saved, "src/helpers/6.ts"]));
    for (const file of [driver, saved, "src/helpers/6.ts"]) {
      const before = entry().fingerprint;
      fs.appendFileSync(path.join(root, file), "\n");
      expect(entry().fingerprint).not.toBe(before);
    }
  });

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
  it("keeps trace follow-up commands executable in a vendored workspace", async () => {
    const root = makeTwoStoryProject();
    writeFile(root, "vibestack/spec.ts", "");
    const result = await invoke(["trace", "--branch", "preview", "--json"], root);
    expect(result.code).toBe(0);
    const { next } = JSON.parse(result.stdout) as { next: string };
    expect(next).toContain("node vibestack/spec.ts qa run --changed --branch=preview");
    expect(next).toContain("node vibestack/spec.ts qa trace --branch=preview");
    expect(next).toContain("node vibestack/spec.ts check");
  });

  it("keeps the invoking workspace launcher for nested package and native trace actions", async () => {
    const workspace = makeProject({ "package.json": '{"name":"workspace","private":true}' });
    const bin = path.join(workspace, "node_modules/.bin/vibestack");
    const cli = path.resolve(import.meta.dirname, "../../spec.ts");
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    if (process.platform === "win32") fs.writeFileSync(bin + ".cmd", `@node "${cli}" %*\r\n`);
    else fs.symlinkSync(cli, bin);
    for (const dir of ["template", "native"]) {
      const target = path.join(workspace, dir);
      fs.renameSync(makeTwoStoryProject(), target);
      if (dir === "native") {
        fs.unlinkSync(path.join(target, "package.json"));
        writeFile(target, "Cargo.toml", '[package]\nname = "native"\nversion = "0.1.0"\n');
      }
      const result = await invoke(["trace", dir, "--branch", "feature/$scope", "--json"], workspace);
      expect(result.code).toBe(0);
      const { next } = JSON.parse(result.stdout) as { next: string };
      expect(next).not.toContain("--dir");
      expect(next).toContain("pnpm exec vibestack qa run --changed " + target + " --branch='feature/$scope'");
      expect(next).toContain("pnpm exec vibestack qa trace " + target + " --branch='feature/$scope'");
      expect(next).toContain("pnpm exec vibestack check " + target);
    }
  });

  it("traces current automated receipts without writing the index or exposing private notes", async () => {
    const root = makeTwoStoryProject();
    const story = discoverStories(root).find((s) => s.title === "Story: Create item")!;
    const branch = "preview";
    const trace = async () => JSON.parse((await invoke(["trace", "--branch", branch, "--story", story.id, "--json"], root)).stdout);
    const first = await trace();
    expect(first.summary).toMatchObject({ total: 1, linked: 1, passing: 0 });
    expect(first.stories[0].qa.status).toBe("new");
    expect(first.next).toContain("qa run --changed --branch=preview");
    const scoped = JSON.parse((await invoke(["trace", root, "--branch", "feature/$scope", "--json"], path.dirname(root))).stdout);
    expect(scoped.next).toContain("qa run --changed " + root + " --branch='feature/$scope'");
    expect(scoped.next).toContain("qa trace " + root + " --branch='feature/$scope'");
    expect(scoped.next).toContain("vibestack check " + root);
    expect(fs.existsSync(path.join(root, QA_INDEX_FILE))).toBe(false);
    const { fingerprint } = planQa(root, { story: story.id, branch }).stories[0];
    expect(first.stories[0].qa.fingerprint).toBe(fingerprint);
    const previous = process.env.NODE_OPTIONS;
    try {
      process.env.NODE_OPTIONS = (previous ?? "") + " --preserve-symlinks";
      expect((await trace()).stories[0].qa.fingerprint).not.toBe(fingerprint);
    } finally {
      if (previous === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = previous;
    }
    const input = { storyId: story.id, fingerprint, status: "pass" as const, branch: "main", note: "private detail" };
    recordQaReceipt(root, input);
    const passed = await trace();
    expect(passed.summary.passing).toBe(1);
    expect(passed.stories[0].qa).toMatchObject({ status: "cached", receipt: { status: "pass", branch: "main" } });
    expect(JSON.stringify(passed)).not.toContain(input.note);
    recordQaReceipt(root, { ...input, branch, manual: true });
    expect((await trace()).stories[0].qa).toMatchObject({ status: "stale", receipt: { manual: true } });
    recordQaReceipt(root, { ...input, branch, status: "fail" });
    expect((await trace()).stories[0].qa.status).toBe("failed");
    recordQaReceipt(root, { ...input, branch });
    writeFile(root, "src/helpers/format.ts", "export const normalizeTitle = (s: string) => s;");
    const changed = await trace();
    expect(changed.summary.passing).toBe(0);
    expect(changed.stories[0].qa.status).toBe("stale");
    expect(changed.stories[0].qa.fingerprint).toBe(planQa(root, { story: story.id, branch }).stories[0].fingerprint);
    writeFile(root, "test/create.test.ts", "// " + story.id + "\n");
    const uncovered = planQa(root, { story: story.id, branch }).stories[0];
    recordQaReceipt(root, { ...input, branch, fingerprint: uncovered.fingerprint });
    expect((await trace()).stories[0].qa.status).toBe("uncovered");
    expect(planQa(root, { story: story.id, branch }).selectedStories).toHaveLength(1);
  });

  it("invalidates only QA receipts affected by the declared Turbo test environment without exposing values", async () => {
    const root = makeProject({
      "package.json": '{"private":true}',
      "pnpm-workspace.yaml": "packages:\n  - apps/*\n",
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "turbo.json": JSON.stringify({ tasks: { test: {}, "@sample/widget#test": { env: ["DEVICE_TARGET"] } } }),
    });
    for (const name of ["widget", "sibling"]) {
      const spec = "spec/" + name + "/index.md";
      const citation = cite(spec, "Story: Select device");
      writeFile(root, spec, [
        "# Devices", "", "## Story: Select device", "", "Pick a test device.", "",
        "### The default device is a phone", "", "Use a phone when no device was selected.", "",
        "```quint", 'pure val defaultDevice = "phone"', "```", "",
      ].join("\n"));
      writeFile(root, `apps/${name}/package.json`, JSON.stringify({ name: "@sample/" + name, scripts: { test: "vitest run" } }));
      const target = name === "widget" ? 'process.env.DEVICE_TARGET ?? "phone"' : '"phone"';
      writeFile(root, `apps/${name}/src/device.ts`, `// ${citation}\nexport const device = () => ${target};`);
      writeFile(root, `apps/${name}/test/device.test.ts`, [
        'import { expect, it } from "vitest";',
        'import { device } from "../src/device.ts";',
        `it('selects a device (${citation})', () => expect(device()).toBe("phone"));`,
      ].join("\n"));
    }
    const branch = "main";
    const plan = () => planQa(root, { branch, changed: true });
    try {
      vi.stubEnv("DEVICE_TARGET", undefined);
      const entries = plan().stories;
      expect(entries).toHaveLength(2);
      for (const { story, fingerprint } of entries) recordQaReceipt(root, { storyId: story.id, fingerprint, status: "pass", branch });
      vi.stubEnv("UNRELATED_TARGET", "untracked");
      expect(plan().selectedStories).toEqual([]);
      const widget = entries.find(({ story }) => story.owner === "apps/widget")!;
      const keys = new Set([widget.fingerprint]);
      for (const target of ["", "private-device-alpha", "private-device-beta"]) {
        vi.stubEnv("DEVICE_TARGET", target);
        const current = plan();
        expect(current.selectedStories.map(({ story, status }) => [story.id, status])).toEqual([[widget.story.id, "stale"]]);
        keys.add(current.selectedStories[0].fingerprint);
      }
      expect(keys.size).toBe(4);
      const report = await invoke(["trace", "--branch", branch, "--story", widget.story.id, "--json"], root);
      expect(report.code, report.stderr || report.stdout).toBe(0);
      expect(JSON.parse(report.stdout).stories[0].qa.status).toBe("stale");
      expect(report.stdout + report.stderr).not.toContain("private-device-");
      vi.stubEnv("DEVICE_TARGET", undefined);
      expect(plan().selectedStories).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects damaged or misfiled receipts without losing other results or silently falling back", () => {
    const root = makeTwoStoryProject();
    const branch = "feature";
    const [create, remove] = planQa(root).selectedStories;
    for (const entry of [create, remove]) {
      for (const name of ["main", branch]) {
        recordQaReceipt(root, { storyId: entry.story.id, fingerprint: entry.fingerprint, status: "pass", branch: name });
      }
    }
    const store = readQaReceipts(root);
    const receipt = store.branches[branch][create.story.id];
    for (const invalid of [{ status: "skip" }, { status: undefined }, { branch: "main" }, { storyId: remove.story.id },
      { recordedAt: "unknown" }, { testFiles: "invalid" }, { manual: 0 }, { testFiles: remove.story.testFiles }]) {
      const entries = { ...store.branches[branch], [create.story.id]: { ...receipt, ...invalid } };
      writeFile(root, QA_RECEIPTS_FILE, JSON.stringify({ ...store, branches: { ...store.branches, [branch]: entries } }));
      const pending = () => planQa(root, { branch }).selectedStories.map((entry) => entry.story.id);
      expect(pending()).toEqual([create.story.id]);
      recordQaReceipt(root, { storyId: remove.story.id, fingerprint: remove.fingerprint, status: "pass", branch });
      expect(pending()).toEqual([create.story.id]);
    }
  });

  it("checks the same shared workspace UI bindings as qa trace", async () => {
    const root = makeTwoStoryProject();
    const id = cite("spec/index.md", "Story: Create item");
    const html = "<button data-story='" + id + "' data-quint='canCreate'>Create</button>";
    writeFile(root, "pnpm-workspace.yaml", "packages:\n  - 'packages/*'\n");
    writeFile(root, "packages/ui/package.json", JSON.stringify({ name: "shared-ui" }));
    writeFile(root, "prototype/create.html", html);
    writeFile(root, "src/App.tsx", "// " + id + "\nexport { Create } from 'shared-ui';");
    const control = "packages/ui/src/Create.tsx";
    writeFile(root, control, "export const Create = () => " + html + ";");
    const { check } = await import("../../pipeline.ts");
    const inspect = () => check(root, false, undefined, "normal", { only: ["prototype"] });
    const stage = async () => (await inspect()).results.find((r) => r.stage === "prototype");
    expect((await invoke(["trace", "--story", id, "--json"], root)).code).toBe(0);
    expect(await stage()).toMatchObject({ ok: true });
    writeFile(root, control, "export const Create = () => <button>Create</button>;");
    expect((await invoke(["trace", "--story", id, "--json"], root)).code).toBe(1);
    expect(await stage()).toMatchObject({ ok: false, detail: expect.stringContaining("rendered interface") });
    expect((await inspect()).next).toContain("`pnpm exec vibestack qa trace`");
    writeFile(root, "vibestack/spec.ts", "export {};");
    expect((await inspect()).next).toContain("`node vibestack/spec.ts qa trace`");
    const setCheckScript = (check: string) => writeFile(root, "package.json", JSON.stringify({
      name: "qa-fixture", type: "module", scripts: { check, qa: "node vibestack/spec.ts qa" },
    }));
    setCheckScript("node --import ./vibestack/ci-check-phase.ts vibestack/spec.ts check");
    expect((await inspect()).next).toContain("`pnpm qa trace`");
    writeFile(root, control, "export const Create = () => " + html + ";");
    expect((await inspect()).next).toContain("`pnpm check`");
    setCheckScript("node --max-old-space-size=4096 --import ./vibestack/ci-check-phase.ts vibestack/spec.ts check");
    expect((await inspect()).next).toContain("`pnpm check`");
  }, 120_000);

  it("checks HTML and JSX bindings against an exact story, local Quint and active journey, invalidating only affected receipts", async () => {
    const root = makeTwoStoryProject();
    const id = cite("spec/index.md", "Story: Create item");
    const action = (name: string) => "<button data-story='" + id + "' data-quint='" + name + "'>Create</button>";
    const page = "prototype/nested/create.html";
    const html = action("canCreate");
    writeFile(root, page, '<script>const markup = "<i data-story=bogus>"</script><!-- <i data-story=wrong> -->' + html);
    writeFile(root, "src/App.tsx", "export const App = () => " + html + ";\n");
    const trace = () => invoke(["trace", "--story", id, "--json"], root);
    const result = await trace();
    expect(result.code).toBe(0);
    const row = JSON.parse(result.stdout).stories[0];
    expect(row.bindings.map((mark: { file: string }) => mark.file)).toEqual([page, "src/App.tsx"]);
    expect(row.rules[0].definitions).toEqual(["canCreate"]);
    expect(row.citations).toContainEqual({ at: "src/create.ts:1", heading: "Story: Create item" });
    writeFile(root, "src/App.tsx", "// " + id + "\nexport const App = () => <button>Create</button>;");
    expect(JSON.parse((await trace()).stdout).problems.join(" ")).toContain("rendered interface");
    writeFile(root, "src/App.tsx", "export const App = () => " + html + ";");
    expect(row.journeyFiles).toEqual(["test/create.test.ts"]);
    const plan = planQa(root, { all: true });
    for (const entry of plan.stories) if (entry.story.journeyFiles.length) {
      recordQaReceipt(root, { storyId: entry.story.id, fingerprint: entry.fingerprint, status: "pass" });
    }
    expect(planQa(root).summary.cached).toBe(2);
    writeFile(root, page, html.replace("Create</", "Create now</"));
    const changed = planQa(root, { changed: true });
    expect(changed.selectedTestFiles).toEqual(["test/create.test.ts"]);
    expect(changed.stories.find((e) => e.story.id === id)?.trackedFiles).toEqual(expect.arrayContaining([page, "src/App.tsx"]));
    for (const [bad, problem] of [
      [action("canDelete"), "canDelete"],
      [html.replace("Story: Create item", "Story: Gone"), "Unknown link"],
      ["<!-- " + html + " -->", "add data-story"],
      ['<main style="display: none !important">' + html + "</main>", "add data-story"],
      ['<main style="display: none /* hidden */">' + html + "</main>", "add data-story"],
      ["<main hidden>" + html + "</main>", "add data-story"],
      ["<script data-story='" + id + "'></script>", "add data-story"],
      ["<meta data-story='" + id + "'>", "add data-story"],
      [html.replace("data-quint", "data-story='wrong' data-quint"), "duplicate"],
    ]) {
      writeFile(root, page, bad);
      const broken = await trace();
      expect(broken.code).toBe(1);
      expect(JSON.parse(broken.stdout).problems.join(" ")).toContain(problem);
    }
    writeFile(root, page, html);
    for (const inert of [
      "<input type={'hidden'} data-story='" + id + "' data-quint='canCreate' />",
      "<div hidden={true}>" + html + "</div>",
      '<div hidden="">' + html + "</div>",
      "false && " + html,
      "(false as const) && " + html,
      "!true && " + html,
      "<div hidden={true as const}>" + html + "</div>",
      "<div style={{ display: 'NONE' as const }}>" + html + "</div>",
      "<div {...{ hidden: true }}>" + html + "</div>",
      "true ? null : " + html,
      "<div style={{ display: 'none' }}>" + html + "</div>",
    ]) {
      writeFile(root, "src/App.tsx", "export const App = () => " + inert + ";");
      expect(JSON.parse((await trace()).stdout).problems.join(" "), inert).toContain("rendered interface");
    }
    for (const visible of [
      "<div hidden {...{hidden:false}}>" + html + "</div>",
      "<div style={{display:'none', ...{display:'block'}}}>" + html + "</div>",
    ]) {
      writeFile(root, "src/App.tsx", "export const App = () => " + visible + ";");
      expect((await trace()).code, visible).toBe(0);
    }
    writeFile(root, "src/App.tsx", 'export const App = (props: any) => <button data-story={props.id} />;');
    expect((await trace()).code).toBe(1);
    writeFile(root, "src/App.tsx", "export const App = () => " + html + ";");
    writeFile(root, "test/create.test.ts", "// " + id + '\nimport { it } from "vitest";\nit.skip("inactive", () => false);\n');
    writeFile(root, "test/drivers/create.ts", "// " + id + "\nexport const driver = true;");
    writeFile(root, "src/create.ts", "export const example = '" + id + "';");
    const inactive = JSON.parse((await trace()).stdout);
    expect(inactive.ok).toBe(false);
    expect(inactive.stories[0].srcFiles).toEqual([]);
    expect(inactive.stories[0].journeyFiles).toEqual([]);
    expect(inactive.stories[0].supportFiles).toEqual(["test/drivers/create.ts"]);
    expect(inactive.problems.join(" ")).toMatch(/active test/);
    expect((await invoke(["run", "--story", "missing", "--json"], root)).code).toBe(1);
    expect((await invoke(["run", "--story", "Export report", "--json"], root)).code).toBe(1);
  });

  it("checks modeled actions in both directions when a story has two interfaces", async () => {
    const root = makeTwoStoryProject();
    const id = cite("spec/index.md", "Story: Create item");
    const action = (name: string) => "<button data-story='" + id + "' data-quint='" + name + "'>Create</button>";
    const source = path.join(root, "spec/index.md");
    writeFile(root, "spec/index.md", fs.readFileSync(source, "utf8").replace("pure def canCreate", "pure val ready = true\npure def canCreate"));
    writeFile(root, "src/App.tsx", "export const App = () => <>" + action("canCreate") + action("ready") + "</>;");
    const trace = () => invoke(["trace", "--json"], root);
    expect((await trace()).code).toBe(0);
    writeFile(root, "prototype/create.html", action("canCreate"));
    const before = planQa(root, { story: id }).stories[0];
    recordQaReceipt(root, { storyId: id, fingerprint: before.fingerprint, status: "pass" });
    const broken = JSON.parse((await trace()).stdout);
    expect(broken.problems.join(" ")).toMatch(/ready.*prototype/);
    expect(broken.stories[0].qa.status).toBe("cached");
    expect(broken.stories[0].links).toBe("incomplete");
    expect(broken.summary.passing).toBe(0);
    writeFile(root, "prototype/create.html", action("canCreate") + action("ready"));
    expect((await trace()).code).toBe(0);
  });

  it("requires a rendered binding on a configured page and refuses an all-uncovered automated run", async () => {
    const root = makeProject({
      "vibestack.json": JSON.stringify({ explore: { command: "node server.js", page: "src/index.html" } }),
      "spec/index.md": "# Demo\n\n## Story: Work\n\n### Updated\n\n```quint\npure val updated = true\n```\n",
      "prototype/index.html": "<button data-story='spec/index.md, &quot;Story: Work&quot;' data-quint='updated'>Work</button>",
      "src/index.html": "<button>Work</button>",
      "src/app.ts": '// spec/index.md, "Story: Work"\nexport const ok = true;',
    });
    expect(JSON.parse((await invoke(["trace", "--json"], root)).stdout).problems.join(" ")).toContain("rendered interface");
    expect((await invoke(["run", "--all", "--no-cache", "--json"], root)).code).toBe(1);
    expect((await invoke(["run", "--changed", "--json"], root)).code).toBe(1);

    const mixed = makeTwoStoryProject();
    writeFile(mixed, "src/report.ts", `// ${cite("spec/index.md", "Story: Export report")}\nexport const report = 1;`);
    initGitRepo(mixed);
    fs.appendFileSync(path.join(mixed, "src/create.ts"), "\n");
    const run = await invoke(["run", "--changed", "--json"], mixed);
    expect(run.code).toBe(1);
    const result = JSON.parse(run.stdout);
    expect(result.error).toContain("Story: Export report");
    expect(result.ranTestFiles).toEqual(["test/create.test.ts", "test/delete.test.ts"]);
    expect(result.recorded).toMatchObject([
      { storyId: cite("spec/index.md", "Story: Create item"), status: "pass" },
      { storyId: cite("spec/index.md", "Story: Delete item"), status: "pass" },
    ]);
  });

  it("runs the selected journeys in a mixed changed plan but never passes or records its untested story", async () => {
    const root = makeTwoStoryProject();
    const missing = cite("spec/index.md", "Story: Export report");
    writeFile(root, "src/export.ts", "// " + missing + "\nexport const report = () => 'report';\n");
    const explicit = await invoke(["run", "--story", "spec/index.md", "--changed", "--json"], root);
    expect(explicit.code).toBe(1);
    const chosen = JSON.parse(explicit.stdout);
    expect(chosen).toMatchObject({ ok: false, error: expect.stringContaining(missing), ranTestFiles: ["test/create.test.ts", "test/delete.test.ts"] });
    expect(chosen.recorded.map((receipt: { storyId: string }) => receipt.storyId)).not.toContain(missing);
    const args = ["run", "--changed", "--branch", "preview", "--summary", "--json"];
    const mixed = await invoke(args, root);
    expect(mixed.code).toBe(1);
    expect(JSON.parse(mixed.stdout)).toMatchObject({
      ok: false, skipped: false, error: expect.stringContaining(missing),
      next: expect.stringContaining("qa run --changed --branch=preview"),
      ranTestFiles: ["test/create.test.ts", "test/delete.test.ts"],
      recorded: [
        { storyId: cite("spec/index.md", "Story: Create item"), status: "pass" },
        { storyId: cite("spec/index.md", "Story: Delete item"), status: "pass" },
      ],
    });
    expect(Object.keys(readQaReceipts(root).branches.preview)).toHaveLength(2);
    expect(planQa(root, { branch: "preview" }).summary).toMatchObject({ cached: 2, uncovered: 1 });
    const cached = await invoke(args, root);
    expect(cached.code).toBe(1);
    expect(JSON.parse(cached.stdout)).toMatchObject({ error: expect.stringContaining(missing), ranTestFiles: [], recorded: [] });
  });

  it("reports both a broken journey and a missing journey in the default mixed changed plan", async () => {
    const root = makeTwoStoryProject();
    const broken = cite("spec/index.md", "Story: Create item");
    const missing = cite("spec/index.md", "Story: Export report");
    writeFile(root, "src/export.ts", "// " + missing + "\nexport const report = () => 'report';\n");
    writeFile(root, "src/create.ts", "// " + broken + "\nexport const createItem = (title: string) => title;\n");
    const mixed = await invoke(["run", "--branch", "preview"], root);
    expect(mixed.code).toBe(1);
    expect(mixed.stderr).toContain(missing);
    expect(mixed.stderr).toContain(broken);
    expect(mixed.stdout).toContain("evidence:");
    expect(mixed.stdout).toContain("qa trace --branch=preview");
    expect(mixed.stdout).toContain("qa run --changed --branch=preview");
    const receipts = readQaReceipts(root).branches.preview;
    expect(receipts[broken].status).toBe("fail");
    expect(receipts[cite("spec/index.md", "Story: Delete item")].status).toBe("pass");
    expect(receipts[missing]).toBeUndefined();
  });

  it("requires a qualified citation for repeated rule headings and maps it to only the owning story", () => {
    const root = makeTwoStoryProject();
    const file = path.join(root, "spec/index.md");
    const rule = "Title must be non-empty";
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("Deleted items are removed", rule));
    const subject = (heading: string) => "// " + cite("spec/index.md", heading) + '\nit("deletes", () => remove("a"));\n';
    writeFile(root, "test/delete.test.ts", subject(rule));
    expect(discoverStories(root).every((s) => !s.testFiles.includes("test/delete.test.ts"))).toBe(true);
    expect(danglingCitations(root, readSpecs(root)).join(" ")).toContain("ambiguous");
    writeFile(root, "test/delete.test.ts", subject("Story: Delete item / " + rule));
    expect(discoverStories(root).filter((s) => s.testFiles.includes("test/delete.test.ts")).map((s) => s.title)).toEqual(["Story: Delete item"]);
    expect(danglingCitations(root, readSpecs(root)).join(" ")).not.toContain("test/delete.test.ts");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("Shared counter", rule).replace("### " + rule + "\n\nDeleting", "### Another rule\n\nDeleting"));
    writeFile(root, "test/delete.test.ts", subject(rule));
    expect(planQa(root).stories.every(({ story }) => !story.testFiles.includes("test/delete.test.ts"))).toBe(true);
  });

  it("does not reuse a passing file for an inactive story, or a passing result after its inputs change", async () => {
    const root = makeTwoStoryProject();
    const id = cite("spec/index.md", "Story: Create item");
    writeFile(root, "test/create.test.ts", [
      'import { it, expect } from "vitest";',
      'import fs from "node:fs";',
      'import { createItem } from "../src/create.ts";',
      "// " + id,
      'it("change", () => { expect(createItem("hi")).toBe("hi"); fs.appendFileSync("src/create.ts", "\\n"); });',
    ].join("\n"));
    const answer = await invoke(["run", "--story", id, "--json"], root);
    expect(answer.code).toBe(1);
    expect(JSON.parse(answer.stdout).recorded[0].note).toContain("inputs changed");
    writeFile(root, "test/create.test.ts", [
      'import { it, expect } from "vitest";',
      "// " + id,
      'it.skip("inactive", () => expect(1).toBe(1));',
      '// ' + cite("spec/index.md", "Story: Delete item"),
      'it("other", () => expect(1).toBe(1));',
    ].join("\n"));
    const shared = await invoke(["run", "--all", "--json"], root);
    expect(shared.code).toBe(1);
    expect(JSON.parse(shared.stdout).recorded).toEqual(expect.arrayContaining([expect.objectContaining({ storyId: id, status: "fail" })]));
  });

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
    expect(planJson.next).toContain("vibestack qa run --changed");
    const scoped = await invoke(["plan", ".", "--story", "Create item", "--branch", "qa review", "--json"], root);
    expect(scoped.code).toBe(0);
    expect(JSON.parse(scoped.stdout).next).toContain(" --branch='qa review' --story='Create item'");
    expect(JSON.parse(scoped.stdout).next).toContain("qa run " + root);
    const modelOnly = await invoke(["plan", "--story", "Export report", "--json"], root);
    expect(JSON.parse(modelOnly.stdout).next).toContain("vibestack check");
    expect(JSON.parse(modelOnly.stdout).next).not.toContain("qa run");
    for (const selection of [["plan", "--story", "Missing item"], ["run", "--story="], ["run", "missing-directory"], ["run", ".", "."]]) {
      const invalid = await invoke([...selection, "--json"], root);
      expect(invalid.code, invalid.stdout).toBe(1);
      expect(JSON.parse(invalid.stdout).next).toMatch(/vibestack qa (trace|--help)/);
    }
    for (const selection of [["run", "--branch"], ["trace", "--story"], ["plan", "--base", "--changed"], ["record", "--note", "--story=Create item"]]) {
      const invalid = await invoke([...selection, "--json"], root);
      expect(invalid.code).toBe(1);
      expect(JSON.parse(invalid.stdout)).toMatchObject({ ok: false, error: `${selection[1]} requires a value`, next: expect.stringContaining("qa --help") });
    }
    expect(fs.existsSync(path.join(root, QA_RECEIPTS_FILE))).toBe(false);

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
    expect(planQa(root).stories.find((entry) => entry.story.title === "Story: Export report")?.status).toBe("uncovered");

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
    const indexFile = path.join(root, QA_INDEX_FILE);
    const readIndex = () => ({
      text: fs.readFileSync(indexFile, "utf8"),
      inode: fs.statSync(indexFile, { bigint: true }).ino,
    });
    let previousIndex = readIndex();
    const started = performance.now();
    const cachedRun = await invoke(["run", "--changed", "--json"], root);
    const elapsedMs = performance.now() - started;
    expect(cachedRun.code).toBe(0);
    const cachedJson = JSON.parse(cachedRun.stdout);
    expect(cachedJson.ok).toBe(true);
    expect(cachedJson.skipped).toBe(true);
    expect(cachedJson.next).toContain("vibestack check");
    expect(cachedJson.ranTestFiles).toEqual([]);
    expect(elapsedMs).toBeLessThan(100);
    let currentIndex = readIndex();
    for (let i = 0; currentIndex.text !== previousIndex.text && i < 3; i++) {
      previousIndex = currentIndex;
      expect((await invoke(["run", "--changed", "--json"], root)).code).toBe(0);
      currentIndex = readIndex();
    }
    expect(currentIndex).toEqual(previousIndex);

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
        `  it("${"long journey ".repeat(18)}fails intentionally", () => { expect(createItem("hi")).toBe("WRONG"); });`,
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
    expect(failJson.next).toContain("qa run --changed");
    expect(fs.existsSync(failJson.evidence[0].summaryPath)).toBe(true);
    expect(failJson.recorded[0].note).toContain("WRONG");
    expect(fs.readFileSync(failJson.evidence[0].summaryPath, "utf8")).toContain("fails intentionally");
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
    const literal = await invoke(["record", "--story=Export report", "--status=pass", "--note=--json", "--json"], root);
    expect(literal.code).toBe(0);
    expect(JSON.parse(literal.stdout).receipt.note).toBe("--json");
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
        'import fs from "node:fs";',
        "",
        `// ${cite("spec/index.md", "Story: Alpha flow")}`,
        'describe(`al\\u0070ha flow`, () => {',
        '  describe("nested", () => { it("passes alpha", () => { expect(1 + 1).toBe(2); }); });',
        "});",
        "",
        `// ${cite("spec/index.md", "Story: Beta flow")}`,
        'describe("alpha flow extra", () => {',
        '  it("writes a marker", () => fs.writeFileSync("unrelated-ran", ""));',
        '  it("fails beta intentionally", () => { expect(1).toBe(2); });',
        "});",
        'it("alpha flow", () => fs.writeFileSync("unrelated-ran", ""));',
        "",
      ].join("\n"),
    });

    const stories = discoverStories(root);
    const alpha = stories.find((s) => s.title === "Story: Alpha flow")!;
    const filter = resolveSurgicalTestFilter(path.join(root, "test/flows.test.ts"), [alpha]);
    expect(filter?.pattern).toBe("^alpha flow > ");

    // Running ONLY Alpha flow passes even though Beta flow in the same file fails!
    const alphaRun = await invoke(["run", "--story", "Alpha flow", "--json"], root);
    expect(fs.existsSync(path.join(root, "unrelated-ran"))).toBe(false);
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
    Object.assign(rawIndex.files["test/create.test.ts"], { citationsSpecDir: "links-v3:spec", citations: [] });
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

  it("preserves a live writer's receipts and recovers after a writer exits", async () => {
    const root = makeTwoStoryProject();
    const record = (status: "pass" | "fail") => invoke(["record", "--story", "Create item", "--status", status, "--json"], root);
    expect((await record("pass")).code).toBe(0);
    const file = path.join(root, QA_RECEIPTS_FILE);
    const before = fs.readFileSync(file, "utf8");
    const lock = path.join(path.dirname(file), "receipts.lock");
    fs.writeFileSync(lock, `${process.pid}\n`, { flag: "wx" });
    fs.utimesSync(lock, 1, 1);
    for (const result of [await record("fail"), await invoke(["clean", "--json"], root)]) {
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: expect.stringContaining("receipts.lock") });
    }
    expect(fs.readFileSync(lock, "utf8")).toBe(`${process.pid}\n`);
    expect(fs.readFileSync(file, "utf8")).toBe(before);

    const exited = spawnSync(process.execPath, ["-e", ""]);
    expect(exited.status).toBe(0);
    fs.writeFileSync(lock, `${exited.pid}\n`);
    const restored = await record("fail");
    expect(restored.code).toBe(0);
    const { branch, storyId } = JSON.parse(restored.stdout).receipt;
    expect(readQaReceipts(root).branches[branch][storyId].status).toBe("fail");
    expect(fs.existsSync(lock)).toBe(false);
    expect(clearQaCache(root).removed).toBe(true);
    expect(fs.existsSync(path.dirname(file))).toBe(false);
  });

  it("updates every story when a shared import becomes available after the first plan", () => {
    const root = makeTwoStoryProject();
    writeFile(root, "test/drivers/index.ts", 'import "../../derived/model.ts";');
    const linked = planQa(root, { all: true }).stories.filter(({ story }) => story.journeyFiles.length > 0);
    expect(linked).toHaveLength(2);
    type Index = NonNullable<ReturnType<typeof createQaFingerprintMemo>["disk"]>["index"];
    const index = JSON.parse(fs.readFileSync(path.join(root, QA_INDEX_FILE), "utf8")) as Index;
    for (const entry of Object.values(index.files)) entry.settled = true;
    writeFile(root, "derived/model.ts", 'export const version = 1;');
    const disk = { index, nowNs: BigInt(Date.now() + 10_000) * 1_000_000n, dirty: false };
    for (const { story, fingerprint } of linked) {
      const memo = createQaFingerprintMemo(undefined, root);
      memo.disk = disk;
      const updated = computeStoryFingerprint(root, story, { memo });
      expect(updated.closureFiles).toContain("derived/model.ts");
      expect(updated.fingerprint).not.toBe(fingerprint);
      expect(updated.fingerprint).toBe(computeStoryFingerprint(root, story).fingerprint);
    }
  });

  it("rechecks the target when an exact local import shadows a TypeScript fallback", () => {
    const root = makeTwoStoryProject();
    const original = planQa(root).stories[0];
    settleQaIndex(root);
    writeFile(root, "src/helpers/format.js", "export const normalizeTitle = (s) => s.toUpperCase();");
    const exact = planQa(root).stories[0];
    expect(exact.closureFiles).toContain("src/helpers/format.js");
    expect(exact.closureFiles).not.toContain("src/helpers/format.ts");
    expect(exact.fingerprint).not.toBe(original.fingerprint);
    expect(exact.fingerprint).toBe(computeStoryFingerprint(root, exact.story).fingerprint);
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

  it("invalidates only the journeys using changed nested runner setup, TypeScript config or deployment inputs", () => {
    const root = makeTwoStoryProject();
    const active = cite("spec/index.md", "Story: Create item");
    const disabled = cite("spec/index.md", "Story: Export report");
    writeFile(root, "deploy/worker.test.ts", [
      'import { it, expect } from "vitest";',
      `it.skip('later (${disabled})', () => expect(false).toBe(false)); it('now (${active})', () => expect(true).toBe(true));`,
    ].join("\n"));
    writeFile(root, "deploy/vitest.config.cts", 'export default { test: { globalSetup: "./deploy/build.ts", setupFiles: ["./environment.ts"] } };');
    writeFile(root, "deploy/build.ts", 'import "./pipeline.ts";');
    writeFile(root, "deploy/environment.ts", 'export const env = "test";');
    writeFile(root, "deploy/pipeline.ts", 'export const mode = "production";');
    writeFile(root, "deploy/tsconfig.json", '{"extends": "../config/strict"}');
    writeFile(root, "config/strict.json", '{"compilerOptions":{"strict":true}}');
    writeFile(root, "vite.config.mts", 'import "./vite-plugin.ts";');
    writeFile(root, "vite-plugin.ts", 'export const mode = "web";');
    writeFile(root, "index.html", "<main />");
    writeFile(root, "public/_headers", "/\n  X-Frame-Options: DENY");
    const read = () => planQa(root, { all: true }).stories;
    const [create, remove, report] = read();
    expect(report.story.testFiles).toContain("deploy/worker.test.ts");
    expect(report.story.journeyFiles).not.toContain("deploy/worker.test.ts");
    expect(create.story.journeyFiles).toContain("deploy/worker.test.ts");
    expect(remove.story.journeyFiles).not.toContain("deploy/worker.test.ts");
    expect(create.trackedFiles).toEqual(expect.arrayContaining([
      "deploy/vitest.config.cts", "deploy/build.ts", "deploy/pipeline.ts", "deploy/environment.ts",
      "config/strict.json", "vite.config.mts", "vite-plugin.ts", "index.html", "public/_headers",
    ]));
    expect(remove.trackedFiles).not.toContain("deploy/pipeline.ts");
    expect(read()[0].fingerprint).toEqual(create.fingerprint);
    writeFile(root, "deploy/pipeline.ts", 'export const mode = "test";');
    const [edited, unchanged] = read();
    expect(edited.fingerprint).not.toEqual(create.fingerprint);
    expect(unchanged.fingerprint).toEqual(remove.fingerprint);
    writeFile(root, "config/strict.json", '{"compilerOptions":{"strict":false}}');
    const [relaxed] = read();
    expect(relaxed.fingerprint).not.toEqual(edited.fingerprint);
    writeFile(root, "public/_headers", "/\n  X-Frame-Options: SAMEORIGIN");
    expect(read()[0].fingerprint).not.toEqual(relaxed.fingerprint);
  });

  it("reruns only stories with computed Vitest setup files, including after a warm cache read", () => {
    const root = makeTwoStoryProject();
    const active = cite("spec/index.md", "Story: Create item");
    writeFile(root, "deploy/worker.test.ts", `import { it } from "vitest"; it('worker (${active})', () => {});`);
    const config = "deploy/vitest.config.ts";
    writeFile(root, "deploy/hooks.ts", "export default () => {};");
    for (const setup of [
      "setupFiles", "globalSetup", 'setupFiles: [setup]', 'globalSetup: "./" + name', 'setupFiles: [...hooks]',
      'globalSetup: [`./${name}`]', 'setupFiles: ["./hooks.ts", "@alias/init"]', '["globalSetup"]: setup',
    ]) {
      writeFile(root, config, "const setupFiles = ['./hooks.ts'], globalSetup = process.env.HOOK; export default { test: { " + setup + " } };");
      for (const entry of planQa(root, { all: true }).stories) {
        recordQaReceipt(root, { storyId: entry.story.id, fingerprint: entry.fingerprint, status: "pass" });
      }
      for (let read = 0; read < 2; read++) {
        const plan = planQa(root, { changed: true });
        expect(plan.selectedStories.map((s) => s.story.title)).toEqual(["Story: Create item"]);
        expect(plan.selectedStories[0]).toMatchObject({ status: "stale", reason: expect.stringContaining(config) });
      }
    }
    for (const hook of ["./hooks.ts", path.join(root, "deploy/hooks.ts")]) {
      writeFile(root, config, `export default { test: { setupFiles: [${JSON.stringify(hook)}] } };`);
      const entry = planQa(root, { all: true }).stories[0];
      expect(entry.trackedFiles).toContain("deploy/hooks.ts");
      recordQaReceipt(root, { storyId: entry.story.id, fingerprint: entry.fingerprint, status: "pass" });
      expect(planQa(root, { changed: true }).selectedStories).toEqual([]);
      writeFile(root, "deploy/hooks.ts", `export default () => ${JSON.stringify(hook)};`);
      expect(planQa(root, { changed: true }).selectedStories.map((s) => s.story.title)).toEqual(["Story: Create item"]);
    }
  });

  it("invalidates only the owning app when a public JSON response appears, changes or disappears", () => {
    const root = makeProject({
      "package.json": '{"name":"workspace","private":true}',
      "pnpm-workspace.yaml": "packages:\n  - apps/*\n",
    });
    for (const owner of ["app", "admin"]) {
      const spec = `spec/${owner}/index.md`;
      const citation = cite(spec, "Story: Hear back");
      writeFile(root, spec, "# App\n\n## Story: Hear back\n\nReceive a greeting.\n");
      writeFile(root, `apps/${owner}/package.json`, JSON.stringify({ name: `@repo/${owner}` }));
      writeFile(root, `apps/${owner}/src/reply.ts`, `// ${citation}\nexport const reply = () => fetch("/echo/0.json");`);
      writeFile(root, `apps/${owner}/test/reply.browser.test.ts`, [
        'import { expect, it } from "vitest";',
        'import { reply } from "../src/reply.ts";',
        `// ${citation}`,
        'it("hears back", async () => expect((await reply()).ok).toBe(true));',
      ].join("\n"));
    }
    const response = "apps/app/public/echo/0.json";
    const read = () => planQa(root, { all: true }).stories;
    const pass = (entry: ReturnType<typeof read>[number]) => recordQaReceipt(root, {
      storyId: entry.story.id, fingerprint: entry.fingerprint, status: "pass",
    });
    for (const entry of read()) pass(entry);
    const app = () => read().find((entry) => entry.story.owner === "apps/app")!;
    expect(app().status).toBe("cached");
    writeFile(root, response, '{"id":0,"reply":"Hello"}');
    const added = app();
    expect(added.trackedFiles).toContain(response);
    expect(added.status).toBe("stale");
    pass(added);
    expect(app().status).toBe("cached");
    writeFile(root, response, '{"id":0,"reply":"Howdy"}');
    const edited = app();
    expect(edited.status).toBe("stale");
    pass(edited);
    fs.unlinkSync(path.join(root, response));
    expect(app().status).toBe("stale");
    expect(read().find((entry) => entry.story.owner === "apps/admin")?.status).toBe("cached");
  });

  it("invalidates mapped TypeScript inputs when paths change, including an earlier fallback becoming available", () => {
    const root = makeTwoStoryProject();
    writeFile(root, "tsconfig.json", '{"extends":"./config/paths.json"}');
    const paths = (base: string) => JSON.stringify({ compilerOptions: {
      paths: { "@/*": ["../src/override/*", "../src/" + base + "/*"] },
    } });
    writeFile(root, "config/paths.json", paths("helpers"));
    writeFile(root, "src/create.ts", [
      `// ${cite("spec/index.md", "Story: Create item")}`,
      'import { normalizeTitle } from "@/format";',
      "export const createItem = (title: string) => normalizeTitle(title);",
    ].join("\n"));
    const read = () => planQa(root, { all: true }).stories;
    const [first, remove] = read();
    expect(first.closureFiles).toContain("src/helpers/format.ts");
    expect(remove.closureFiles).not.toContain("src/helpers/format.ts");
    writeFile(root, "src/helpers/format.ts", "export const normalizeTitle = (s: string) => s.toLowerCase();");
    const [edited, untouched] = read();
    expect(edited.fingerprint).not.toEqual(first.fingerprint);
    expect(untouched.fingerprint).toEqual(remove.fingerprint);

    writeFile(root, "src/alternate/format.ts", "export const normalizeTitle = (s: string) => s.toUpperCase();");
    writeFile(root, "config/paths.json", paths("alternate"));
    const [retargeted] = read();
    expect(retargeted.closureFiles).toContain("src/alternate/format.ts");
    expect(retargeted.closureFiles).not.toContain("src/helpers/format.ts");
    const index = path.join(root, QA_INDEX_FILE);
    const disk = JSON.parse(fs.readFileSync(index, "utf8")) as { files: Record<string, { settled: boolean }> };
    for (const entry of Object.values(disk.files)) entry.settled = true;
    fs.writeFileSync(index, JSON.stringify(disk));
    writeFile(root, "src/override/format.ts", "export const normalizeTitle = (s: string) => s;");
    const [overridden] = read();
    expect(overridden.closureFiles).toContain("src/override/format.ts");
    expect(overridden.fingerprint).not.toEqual(retargeted.fingerprint);
  });

  it("invalidates a passing QA receipt when the driver configuration changes without moving the driver", () => {
    const root = makeTwoStoryProject();
    const config = (probeRaw: boolean) => JSON.stringify({ drivers: { index: { command: "node test/drivers/index.ts", probeRaw } } });
    writeFile(root, "test/drivers/index.ts", "export const driver = {};");
    writeFile(root, "vibestack.json", config(false));
    const read = () => planQa(root, { all: true }).stories[0]!;
    const first = read();
    expect(first.trackedFiles).toContain("vibestack.json");
    recordQaReceipt(root, { storyId: first.story.id, fingerprint: first.fingerprint, status: "pass" });
    expect(read().status).toBe("cached");
    writeFile(root, "vibestack.json", config(true));
    expect(read().status).toBe("stale");
  });

  it("tracks workspace package imports and owning config files in story fingerprints", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ name: "ws-root", private: true }, null, 2),
      "pnpm-workspace.yaml": "packages:\n  - apps/*\n  - packages/*\n",
      "spec/app/index.md": "# App\n\n## Story: Format greeting\n\nUses shared formatter.\n",
      "packages/shared/package.json": JSON.stringify({
        name: "@repo/shared",
        type: "module",
        exports: {
          ".": { types: "./dist/index.d.ts", import: { "greeting-preview": "./preview/entry.ts" }, default: "./dist/index.js" },
          "./compact": "./preview/compact.ts",
        },
      }, null, 2),
      "packages/shared/src/index.ts": 'export const format = (s: string) => `Hello, ${s}!`;\n',
      "packages/shared/preview/entry.ts": 'export { format } from "./greeting.js";',
      "packages/shared/preview/greeting.ts": 'export const format = (s: string) => `Hello, ${s}!`;',
      "packages/shared/preview/compact.ts": 'export const format = (s: string) => s;',
      "apps/app/package.json": JSON.stringify({
        name: "@repo/app",
        type: "module",
        dependencies: { "@repo/shared": "workspace:*" },
      }, null, 2),
      "apps/app/src/greet.ts": `// ${cite("spec/app/index.md", "Story: Format greeting")}\nimport { format } from "@repo/shared";\nexport const greet = (n: string) => format(n);\n`,
      "apps/app/test/greet.test.ts": `// ${cite("spec/app/index.md", "Story: Format greeting")}\nimport { expect, it } from "vitest";\nimport { greet } from "../src/greet.ts";\nit("greets Ada", () => expect(greet("Ada")).toBe("Hello, Ada!"));\n`,
    });

    const plan1 = planQa(root, { all: true });
    const entry1 = plan1.stories[0];
    expect(entry1.closureFiles).toContain("packages/shared/src/index.ts");
    expect(entry1.trackedFiles).toContain("apps/app/package.json");
    recordQaReceipt(root, { storyId: entry1.story.id, fingerprint: entry1.fingerprint, status: "pass" });
    expect(planQa(root, { changed: true }).selectedStories).toEqual([]);

    settleQaIndex(root);
    writeFile(root, "packages/shared/dist/index.d.ts", "export declare const format: (s: string) => string;");
    writeFile(root, "packages/shared/dist/index.js", 'export const format = (s) => `Hello, ${s}!`;');
    const built = planQa(root, { changed: true }).stories[0];
    expect(built.status).toBe("stale");
    expect(built.closureFiles).toEqual(expect.arrayContaining(["packages/shared/dist/index.js", "packages/shared/dist/index.d.ts"]));
    expect(built.fingerprint).toBe(computeStoryFingerprint(root, built.story).fingerprint);
    recordQaReceipt(root, { storyId: built.story.id, fingerprint: built.fingerprint, status: "pass" });
    settleQaIndex(root);
    expect(planQa(root, { changed: true }).selectedStories).toEqual([]);
    writeFile(root, "packages/shared/preview/compact.ts", 'export const format = (s: string) => s.trim();');
    expect(planQa(root, { changed: true }).selectedStories).toEqual([]);
    writeFile(root, "packages/shared/preview/greeting.ts", 'export const format = (s: string) => `Welcome, ${s}!`;');
    const preview = planQa(root, { changed: true }).stories[0];
    expect(preview.status).toBe("stale");
    expect(preview.closureFiles).toContain("packages/shared/preview/greeting.ts");
    expect(preview.closureFiles).not.toContain("packages/shared/preview/compact.ts");
    expect(preview.fingerprint).toBe(computeStoryFingerprint(root, preview.story).fingerprint);
    recordQaReceipt(root, { storyId: preview.story.id, fingerprint: preview.fingerprint, status: "pass" });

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
    const peer = "packages/peer/src/action.vibe";
    writeFile(root, "apps/app/turbo.json", JSON.stringify({
      extends: ["//"], tasks: { test: { inputs: ["$TURBO_DEFAULT$", "$TURBO_ROOT$/packages/*/src/**/*.vibe"] } },
    }));
    writeFile(root, peer, "export const action = 1");
    const linked = planQa(root, { changed: true }).stories[0];
    expect(linked.trackedFiles).toContain(peer);
    recordQaReceipt(root, { storyId: linked.story.id, fingerprint: linked.fingerprint, status: "pass" });
    writeFile(root, "packages/peer/src/notes.txt", "unrelated");
    expect(planQa(root, { changed: true }).selectedStories).toEqual([]);
    writeFile(root, peer, "export const action = 2");
    expect(planQa(root, { changed: true }).stories[0].status).toBe("stale");
    writeFile(root, "apps/app/turbo.json", '{"tasks":{"test":{"inputs":["$TURBO_ROOT$/../outside"]}}}');
    const unsafe = planQa(root, { changed: true }).stories[0];
    recordQaReceipt(root, { storyId: unsafe.story.id, fingerprint: unsafe.fingerprint, status: "pass" });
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

  it("retains the enclosing suite after an effect block in a VibeLang journey", () => {
    const root = makeTwoStoryProject();
    const file = "test/real.test.vibe";
    writeFile(root, file, [
      'describe.concurrent("outer", () => {',
      '  it.live("first", effect () => { provide services { try scoped(effect { try run() }) } });',
      '  // ' + cite("spec/index.md", "Story: Delete item"),
      '  it.live("next", () => effect { provide services { try remove() } });',
      '});',
    ].join("\n"));
    const story = discoverStories(root).find((s) => s.title === "Story: Delete item")!;
    const filter = resolveSurgicalTestFilter(path.join(root, file), [story]);
    expect(filter?.pattern).toBe("^outer > next$");
    expect(filter?.storyMatchers.get(story.id)?.[0].names).toEqual(["outer", "next"]);
  });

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
      `// ${cite("spec/index.md", "Story: Login")}\nit(\`login \${Date.now()}\`, () => { expect(1).toBe(1); });\nit("other", () => { expect(1).toBe(1); });\n`,
      `// ${cite("spec/index.md", "Story: Login")}\nit.each([1, 2])("login %s", () => { expect(1).toBe(1); });\nit("other", () => { expect(1).toBe(1); });\n`,
      `// ${cite("spec/index.md", "Story: Login")}\nit.for([1, 2])("login %s", () => { expect(1).toBe(1); });\nit("other", () => { expect(1).toBe(1); });\n`,
    ]) {
      writeFile(root, "test/dynamic.test.ts", `import { expect, it } from "vitest";\n${dynamicBody}`);
      expect(resolveSurgicalTestFilter(path.join(root, "test/dynamic.test.ts"), [loginStory])).toBeUndefined();
    }
  });

  it("decodes quoted headings once per citation and preserves the exact source span", () => {
    const heading = 'Story: "Use my location" in C:\\Docs and "Go"';
    const citation = 'spec/index.md, ' + JSON.stringify(heading);
    const next = cite("spec/index.md", "Story: Continue");
    for (const file of ["src/app.ts", "src/app.vibe", "src/app.rs", "src/app.py", "src/App.java", "src/App.kt", "test/app.test.ts"]) {
      const title = file.startsWith("test/");
      const prefix = file.endsWith(".py") ? "#" : "//";
      const source = title ? "it(" + JSON.stringify(citation + "; " + next) + ", () => {});" : prefix + " " + citation + "; " + next;
      const spans = fileCitationSpans(file, source, "spec");
      expect(spans.map(({ citation }) => citation.heading), file).toEqual([heading, "Story: Continue"]);
      expect(spans.map(({ start, end }) => source.slice(start, end)), file)
        .toEqual([citation, next].map((text) => title ? JSON.stringify(text).slice(1, -1) : text));
    }
  });

  it("keeps literal paths distinct from escaped headings when matching adjacent citations and selecting tests", () => {
    const spec = "spec/index.md";
    const headings = ["Story: C:\\", "Story: \\\\server\\share", "Story: \\server\\share", 'Story: "Go" in C:\\Docs'];
    const links = headings.map((heading, i) => i === 3 ? spec + ", " + JSON.stringify(heading) : cite(spec, heading));
    const source = "// " + links.join("; ");
    const spans = fileCitationSpans("src/paths.ts", source, "spec");
    expect(spans.map(({ start, end }) => source.slice(start, end))).toEqual(links);
    const test = "test/paths.test.ts";
    const root = makeProject({
      "package.json": '{"name":"paths","type":"module"}',
      [spec]: "# Paths\n\n" + headings.map((heading) => "## " + heading + "\n\nOpen the path.\n").join("\n"),
      "src/paths.ts": source + "\nexport const open = () => true;\n",
      [test]: [
        'import { it, expect } from "vitest";',
        'import { open } from "../src/paths.ts";',
        ...links.map((link, i) => 'it("case ' + i + '", () => { /* ' + link + ' */ expect(open()).toBe(true); });'),
      ].join("\n"),
    });
    expect(danglingCitations(root, readSpecs(root))).toEqual([]);
    const stories = discoverStories(root);
    expect(stories.map((story) => story.title)).toEqual(headings);
    const citedAt = citationLookup(root);
    for (const [i, story] of stories.entries()) {
      expect(citedAt(spec, story.title).sort()).toEqual(["src/paths.ts:1", test + ":" + (i + 3)]);
      expect(story.srcFiles).toEqual(["src/paths.ts"]);
      expect(story.journeyFiles).toEqual([test]);
      expect(resolveSurgicalTestFilter(path.join(root, test), [story])?.pattern).toBe("^case " + i + "$");
    }
  });

  it("runs the exact sibling for a qualified rule in a single-line aliased suite", async () => {
    const root = makeTwoStoryProject();
    const rule = "Title must be non-empty";
    const spec = path.join(root, "spec/index.md");
    fs.writeFileSync(spec, fs.readFileSync(spec, "utf8").replace("Deleted items are removed", rule));
    const create = cite("spec/index.md", "Story: Create item / " + rule);
    const remove = cite("spec/index.md", "Story: Delete item / " + rule);
    const source = path.join(root, "src/delete.ts");
    fs.writeFileSync(source, fs.readFileSync(source, "utf8").replace(cite("spec/index.md", "Deleted items are removed"), remove));
    const testFile = "test/combined.test.ts";
    writeFile(root, testFile, [
      'import { describe as group, it as scenario, expect } from "vitest";',
      'import * as v from "vitest";',
      'import { createItem } from "../src/create.ts";',
      `group("actions", () => { scenario('wrong (${remove})', () => expect(true).toBe(false)); /* ${create} */ v.it("right", () => expect(createItem(" x ")).toBe("x")); });`,
    ].join("\n"));
    const quoted = "test/quoted.test.ts";
    const escaped = create.replaceAll('"', '\\"');
    const titles = [
      'import { it, expect } from "vitest";',
      `const unused = () => ${JSON.stringify(remove)};`,
      String.raw`it("create \\ \u{1f4dd} (${escaped})", () => expect(true).toBe(true));`,
      `it('owner\\'s draft (${escaped})', () => expect(true).toBe(true));`,
      'it(`a \\`draft\\` (' + escaped + '\\',
      ')`, () => expect(true).toBe(true));',
      'it("a `draft` error", () => expect(true).toBe(false));',
    ].join("\n");
    writeFile(root, quoted, titles);
    expect(fileCitationSpans(quoted, titles, "spec").map(({ start, end, citation }) => [citation.at, titles.slice(start, end)]))
      .toEqual([3, 4, 5].map((line) => [quoted + ":" + line, escaped]));
    const [first, second] = discoverStories(root);
    expect(first.testFiles).toContain(quoted);
    expect(second.testFiles).not.toContain(quoted);
    expect(resolveSurgicalTestFilter(path.join(root, quoted), [first])?.storyBlocks.get(first.id)).toContain("a `draft` (" + create + ")");
    expect(resolveSurgicalTestFilter(path.join(root, testFile), [first])?.pattern).toBe("^actions > right$");
    expect(resolveSurgicalTestFilter(path.join(root, testFile), [second])?.storyBlocks.get(second.id)).toEqual([`actions wrong (${remove})`]);
    const run = await invoke(["run", "--story", first.title, "--json"], root);
    expect(run.code, run.stdout).toBe(0);
    const receipt = JSON.parse(run.stdout).recorded[0];
    expect(receipt.status).toBe("pass");
    expect(receipt.testFiles).toContain(quoted);
  });

  it("retains exact runtime attribution when file headers, tables and hidden registrations share a suite", async () => {
    const names = ["File", "Disabled", "Table", "Missing", "Partial", "Conditional", "Prefix", "Tagged", "Inactive tagged", "Partial table", "Long case"];
    const id = (name: string) => cite("spec/index.md", "Story: " + name);
    const root = makeProject({
      "package.json": '{"name":"attribution","type":"module"}',
      "spec/index.md": "# Checks\n\n" + names.map((name) => "## Story: " + name + "\n\nChecks " + name + ".\n").join("\n"),
      "test/long.test.ts": [
        'import { it } from "vitest";',
        "// " + id("Long case"),
        `it("${"long title ".repeat(25)}", () => { throw new Error("counter did not update https://example.invalid/api?token=fixture-value"); });`,
      ].join("\n"),
      "test/mixed.test.ts": [
        "// " + id("File"),
        'import { describe, expect, it } from "vitest";',
        "// " + id("Disabled"),
        'it("disabled", ({ skip }) => skip());',
        "// " + id("Table"),
        'it.each([1, 2])("row %i", (n) => expect(n).toBeGreaterThan(0));',
        `if (process.argv.length === 0) it('absent (${id("Missing")})', () => expect(true).toBe(true));`,
        "// " + id("Partial"),
        'it("first", () => expect(1).toBe(1));',
        "// " + id("Partial"),
        'it("second", ({ skip }) => skip());',
        "// " + id("Conditional"),
        'it.for([1, 2])("conditional %i", (_, { skip }) => skip());',
        "// " + id("Tagged"),
        'it.each`a | b\n${1} | ${2}`("tagged $a", ({ a, b }) => expect(a).toBeLessThan(b));',
        "// " + id("Partial table"),
        'it.for([1, 2])("bounded %i", (n, { skip }) => { if (n === 2) skip(); expect(n).toBe(1); });',
        "// " + id("Inactive tagged"),
        'if (process.argv.length === 0) it.each`a | b\n${1} | ${2}`("absent $a", () => expect(true).toBe(true));',
        "// " + id("Prefix"),
        'describe("shared", () => { it("hidden", ({ skip }) => skip()); });',
        'describe("shared extra", () => { it("visible", () => expect(true).toBe(true)); });',
      ].join("\n"),
    });
    const mixed = await invoke(["run", "--all", "--json"], root);
    expect(mixed.code).toBe(1);
    const receipts = JSON.parse(mixed.stdout).recorded as { storyId: string; status: string; note?: string }[];
    expect(receipts).toHaveLength(names.length);
    for (const name of names) {
      const receipt = receipts.find((row) => row.storyId === id(name));
      expect(receipt?.status, name + " " + mixed.stdout).toBe(["File", "Table", "Tagged"].includes(name) ? "pass" : "fail");
      if (name === "Long case") {
        expect(receipt?.note).toContain("counter did not update");
        expect(receipt?.note).toContain("[REDACTED]");
        expect(mixed.stdout).not.toContain("fixture-value");
        expect(fs.readFileSync(path.join(root, QA_RECEIPTS_FILE), "utf8")).not.toContain("fixture-value");
      } else if (name === "Partial table") expect(receipt?.note).toMatch(/skipped.*bounded 2/);
      else if (receipt?.status === "fail") expect(receipt.note).toContain("no non-skipped assertions");
    }
    expect(receipts.find((row) => row.storyId === id("Partial"))?.note).toContain("second");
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

    const selection = ["run", "--story", "Surgical active", "--json"];
    try {
      vi.stubEnv("VIBESTACK_QA_TIMEOUT_MS", "25");
      const expired = await invoke(selection, skippedRoot);
      expect(expired.code).toBe(1);
      const failure = JSON.parse(expired.stdout);
      expect(failure.recorded).toMatchObject([{ status: "fail", note: expect.stringMatching(/timed out after 25ms.*VIBESTACK_QA_TIMEOUT_MS/) }]);
      expect(JSON.parse(fs.readFileSync(failure.evidence[0].summaryPath, "utf8")).notes[0]).toContain("test/shared.test.ts");
      vi.stubEnv("VIBESTACK_QA_TIMEOUT_MS", "2147483648");
      const retried = await invoke(selection, skippedRoot);
      expect(retried.code, retried.stdout).toBe(0);
      expect(JSON.parse(retried.stdout).recorded).toMatchObject([{ status: "pass" }]);
    } finally {
      vi.unstubAllEnvs();
    }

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
