import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createEmulatorServer, sendJson } from "../emulate/index.ts";
import { exec } from "../run.ts";

const project = path.resolve(import.meta.dirname, "../..");
const sourceCli = path.join(project, "vibestack/spec.ts");

const cite = (specPath: string, title: string): string => `${specPath}, "${title}"`;

function runCli(root: string, ...args: string[]) {
  return exec(process.execPath, [sourceCli, ...args], root);
}

function writeFiles(root: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

function startResponsesFixture(response: { id: string; output_text: string }) {
  return createEmulatorServer({
    createInitial: () => ({ calls: 0 }),
    onRequest: (req, res, ctx) => {
      if (req.method === "POST" && req.pathname === "/v1/responses") {
        ctx.getState().calls += 1;
        sendJson(res, 200, {
          ...response,
          usage: { total_tokens: 12 },
        });
        return;
      }
      sendJson(res, 404, { error: "not found" });
    },
  });
}

export async function verifyEmulateAndQaCli(modules: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-emulate-qa-selftest-")));
  let liveStub: Awaited<ReturnType<typeof startResponsesFixture>> | undefined;
  let localEmulator: Awaited<ReturnType<typeof startResponsesFixture>> | undefined;

  try {
    fs.symlinkSync(modules, path.join(root, "node_modules"), "dir");
    [liveStub, localEmulator] = await Promise.all([
      startResponsesFixture({ id: "resp_live_001", output_text: "hello from live api" }),
      startResponsesFixture({ id: "resp_emu_001", output_text: "hello from emulator" }),
    ]);
    writeFiles(root, {
      "package.json": JSON.stringify({ name: "emulate-qa-fixture", private: true, type: "module" }, null, 2) + "\n",
      "spec/index.md": [
        "# Assistant",
        "",
        "## Story: Ask the assistant",
        "",
        "> As a user, I send a prompt and receive a reply.",
        "",
        "### Reply recorded",
        "",
        "```quint",
        "pure val initial: int = 0",
        "pure def ask(n: int): int = n + 1",
        "```",
        "",
      ].join("\n"),
      "src/openai.ts": [
        `// ${cite("spec/index.md", "Story: Ask the assistant")}`,
        'export const endpoint = process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1/responses";',
        "export const apiKey = process.env.OPENAI_API_KEY;",
        "export const ask = (input: string, url = endpoint) => fetch(url, {",
        '  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input }),',
        "});",
        "",
      ].join("\n"),
      "test/assistant.test.ts": [
        'import { expect, it } from "vitest";',
        'import { ask } from "../src/openai.ts";',
        `it('receives a reply (${cite("spec/index.md", "Story: Ask the assistant")})', async () => {`,
        `  const response = await ask("hi", "${localEmulator.origin}/v1/responses");`,
        "  expect(response.status).toBe(200);",
        '  expect(await response.json()).toMatchObject({ output_text: "hello from emulator" });',
        "});",
        "",
      ].join("\n"),
      "emulators/openai.ts": "export const version = 1;\n",
    });

    const uncoveredAudit = await runCli(root, "emulate", "audit", "--json");
    assert.equal(uncoveredAudit.status, 1, uncoveredAudit.stdout + uncoveredAudit.stderr);
    const uncoveredJson = JSON.parse(uncoveredAudit.stdout) as { ok: boolean; uncovered: { service: string }[] };
    assert.equal(uncoveredJson.ok, false);
    assert.ok(uncoveredJson.uncovered.some((item) => item.service === "openai"));

    writeFiles(root, {
      "emulators/manifest.json": JSON.stringify({
        version: 1,
        entries: [
          {
            service: "openai",
            kind: "llm",
            provider: "vibestack-custom",
            baseUrlEnv: "OPENAI_BASE_URL",
            files: ["emulators/openai.ts"],
            status: "unverified",
            contractHash: "",
          },
        ],
      }, null, 2) + "\n",
    });

    const coveredAudit = await runCli(root, "emulate", "audit", "--json");
    assert.equal(coveredAudit.status, 0, coveredAudit.stdout + coveredAudit.stderr);
    assert.equal((JSON.parse(coveredAudit.stdout) as { ok: boolean }).ok, true);

    const warnStatus = await runCli(root, "emulate", "status", "--json");
    assert.equal(warnStatus.status, 0, warnStatus.stdout + warnStatus.stderr);
    assert.equal((JSON.parse(warnStatus.stdout) as { summary: { unverified: number } }).summary.unverified, 1);

    const strictBefore = await runCli(root, "emulate", "status", "--strict-verified", "--json");
    assert.equal(strictBefore.status, 1, strictBefore.stdout + strictBefore.stderr);

    const captureRes = await runCli(
      root,
      "emulate",
      "capture",
      "--service",
      "openai",
      "--url",
      `${liveStub.origin}/v1/responses`,
      "--method",
      "POST",
      "--header",
      "Authorization: Bearer sk-live-secret-token-1234567890",
      "--body",
      '{"input":"hi"}',
      "--out",
      "emulators/captures/openai/post-v1-responses.json",
      "--json",
    );
    assert.equal(captureRes.status, 0, captureRes.stdout + captureRes.stderr);
    const captureText = fs.readFileSync(path.join(root, "emulators/captures/openai/post-v1-responses.json"), "utf8");
    assert.ok(!captureText.includes("sk-live-secret-token-1234567890"), "captured fixture must redact secrets");

    const verifyRes = await runCli(
      root,
      "emulate",
      "verify",
      "--service",
      "openai",
      "--capture",
      "emulators/captures/openai/post-v1-responses.json",
      "--emulator-url",
      localEmulator.origin,
      "--path",
      "/v1/responses",
      "--method",
      "POST",
      "--body",
      '{"input":"hi"}',
      "--json",
    );
    assert.equal(verifyRes.status, 0, verifyRes.stdout + verifyRes.stderr);
    assert.equal((JSON.parse(verifyRes.stdout) as { ok: boolean }).ok, true);

    const strictAfter = await runCli(root, "emulate", "status", "--strict-verified", "--json");
    assert.equal(strictAfter.status, 0, strictAfter.stdout + strictAfter.stderr);
    assert.equal((JSON.parse(strictAfter.stdout) as { summary: { verified: number } }).summary.verified, 1);

    fs.appendFileSync(path.join(root, "emulators/openai.ts"), "export const changed = true;\n");
    const staleAfter = await runCli(root, "emulate", "status", "--strict-verified", "--json");
    assert.equal(staleAfter.status, 1, staleAfter.stdout + staleAfter.stderr);
    assert.equal((JSON.parse(staleAfter.stdout) as { summary: { stale: number } }).summary.stale, 1);

    const qaPlan = await runCli(root, "qa", "plan", "--all", "--json");
    assert.equal(qaPlan.status, 0, qaPlan.stdout + qaPlan.stderr);
    const planJson = JSON.parse(qaPlan.stdout) as { ok: boolean; summary: { total: number; new: number }; stories: { id: string; status: string }[] };
    assert.equal(planJson.ok, true);
    assert.equal(planJson.summary.total, 1);
    assert.equal(planJson.stories[0]?.id, cite("spec/index.md", "Story: Ask the assistant"));
    assert.equal(planJson.stories[0]?.status, "new");

    const qaRecord = await runCli(root, "qa", "record", "--story", "Ask the assistant", "--status", "pass", "--note", "verified in selftest", "--json");
    assert.equal(qaRecord.status, 0, qaRecord.stdout + qaRecord.stderr);
    assert.partialDeepStrictEqual(JSON.parse(qaRecord.stdout), { receipt: { status: "pass", manual: true } });

    const qaManual = await runCli(root, "qa", "status", "--json");
    assert.equal(qaManual.status, 0, qaManual.stdout + qaManual.stderr);
    assert.partialDeepStrictEqual(JSON.parse(qaManual.stdout), { summary: { stale: 1, cached: 0 } });

    const qaRun = await runCli(root, "qa", "run", "--all", "--json");
    assert.equal(qaRun.status, 0, qaRun.stdout + qaRun.stderr);
    const runJson = JSON.parse(qaRun.stdout);
    assert.deepEqual(runJson.ranTestFiles, ["test/assistant.test.ts"]);
    assert.partialDeepStrictEqual(runJson.recorded, [{ storyId: planJson.stories[0].id, status: "pass" }]);

    const qaCached = await runCli(root, "qa", "status", "--json");
    assert.equal(qaCached.status, 0, qaCached.stdout + qaCached.stderr);
    assert.equal((JSON.parse(qaCached.stdout) as { summary: { cached: number } }).summary.cached, 1);

    fs.appendFileSync(path.join(root, "src/openai.ts"), "export const touched = true;\n");
    const qaStale = await runCli(root, "qa", "status", "--json");
    assert.equal(qaStale.status, 0, qaStale.stdout + qaStale.stderr);
    assert.equal((JSON.parse(qaStale.stdout) as { summary: { stale: number } }).summary.stale, 1);

    const qaClean = await runCli(root, "qa", "clean", "--json");
    assert.equal(qaClean.status, 0, qaClean.stdout + qaClean.stderr);
    assert.equal((JSON.parse(qaClean.stdout) as { removed: boolean }).removed, true);
  } finally {
    await Promise.allSettled([liveStub?.stop(), localEmulator?.stop()]);
    fs.rmSync(root, { recursive: true, force: true });
  }
}
