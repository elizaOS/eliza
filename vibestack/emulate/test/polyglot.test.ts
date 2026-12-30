import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertNoSecrets,
  auditExternalServices,
  captureExchange,
  computeContractHash,
  createEmulatorServer,
  findSecrets,
  loadManifest,
  REDACTED,
  redactHeaders,
  redactPayload,
  redactStringSecrets,
  redactUrl,
  runEmulateCommand,
  saveManifest,
  SecretLeakError,
  sendJson,
  stopEmulators,
  stripCommentsPreservingLines,
  verifyEmulatorParity,
  type RunningEmulator,
} from "../index.ts";

const cleanupDirs: string[] = [];
const runningServers: RunningEmulator<any>[] = [];

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const dest = path.join(root, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  }
}

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const server of runningServers.splice(0)) {
    await server.stop();
  }
  for (const dir of cleanupDirs.splice(0)) {
    await stopEmulators(dir).catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("emulate/polyglot audit & comment stripping", () => {
  it("strips Python # comments and docstrings while preserving line numbers and value strings", () => {
    const py = [
      '"""',
      'Example docstring:',
      'import openai',
      'https://api.openai.com/v1/chat',
      'OPENAI_API_KEY',
      '"""',
      'import stripe  # https://api.anthropic.com/v1/messages',
      'URL = """https://api.resend.com/emails#frag"""',
      'LOCAL = "https://api.twilio.com/2010" # comment with SLACK_API_KEY',
    ].join("\n");

    const lines = stripCommentsPreservingLines(py, ".py");
    expect(lines).toHaveLength(9);
    expect(lines.slice(0, 6).join("\n")).not.toContain("openai");
    expect(lines.slice(0, 6).join("\n")).not.toContain("OPENAI_API_KEY");
    expect(lines[6]).toContain("import stripe");
    expect(lines[6]).not.toContain("anthropic");
    expect(lines[7]).toContain("https://api.resend.com/emails#frag");
    expect(lines[8]).toContain("https://api.twilio.com/2010");
    expect(lines[8]).not.toContain("SLACK_API_KEY");
  });

  it("strips nested /* /* */ */ block comments and preserves raw strings & lifetimes in Rust/Swift/Kotlin", () => {
    const rs = [
      "/* outer /* inner https://api.stripe.com/v1 */ still commented https://api.openai.com/v1 */",
      "pub fn fetch<'a>(url: &'a str) -> &'a str { // https://api.slack.com/api",
      '    let endpoint = r#"https://api.cartesia.ai/tts // not a comment"#;',
      "    let ch = '\"';",
      "    endpoint",
      "}",
    ].join("\n");

    const lines = stripCommentsPreservingLines(rs, ".rs");
    expect(lines).toHaveLength(6);
    expect(lines[0]).not.toContain("stripe");
    expect(lines[0]).not.toContain("openai");
    expect(lines[1]).not.toContain("slack");
    expect(lines[2]).toContain("https://api.cartesia.ai/tts");
  });

  it("audits Rust, Python, Solidity, Swift, and Kotlin sources, SDKs, and HTTP client advisories", () => {
    const root = makeTempDir("vs-emu-polyglot-");
    writeFiles(root, {
      "vibestack.json": JSON.stringify(
        {
          spec: {
            owners: {
              api: { dir: "crates/api", lang: "rust" },
              ml: { dir: "services/ml", lang: "python" },
              vault: { dir: "contracts", lang: "solidity" },
              ios: { dir: "ios", lang: "swift" },
              android: { dir: "android", lang: "kotlin" },
            },
          },
        },
        null,
        2,
      ),
      "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\n',
      "crates/api/Cargo.toml": '[package]\nname = "api"\nversion = "0.1.0"\n',
      "crates/api/src/client.rs": [
        "/* nested /* use async_stripe::Client; */ ignored */",
        "use async_openai::Client;",
        "use aws_sdk_s3::Client as S3;",
        "use reqwest::Client as Http;",
        'pub const BASE: &str = "https://api.openai.com/v1";',
        "// ignore https://api.slack.com/api",
      ].join("\n"),
      "crates/api/target/debug/ignored.rs": 'use teloxide::Bot;\n',
      "services/ml/pyproject.toml": '[project]\nname = "ml"\n',
      "services/ml/ml_pkg/__init__.py": "",
      "services/ml/ml_pkg/worker.py": [
        '"""',
        "Docstring mentions https://api.twilio.com and TWILIO_API_KEY",
        '"""',
        "import httpx",
        "from google import genai",
        "import anthropic  # ignore RESEND_API_KEY",
      ].join("\n"),
      "services/ml/.venv/lib/ignored.py": "import stripe\n",
      "contracts/foundry.toml": '[profile.default]\nsrc = "contracts_src"\n',
      "contracts/contracts_src/Oracle.sol": [
        "// SPDX-License-Identifier: MIT",
        "pragma solidity ^0.8.28;",
        "contract Oracle {",
        '    string public constant FEED = "https://api.chainlink.network/v1";',
        "}",
      ].join("\n"),
      "contracts/out/ignored.sol": 'string constant X = "https://api.stripe.com/v1";\n',
      "ios/Package.swift": "// swift-tools-version: 5.9\n",
      "ios/Sources/App/Network.swift": [
        "import OpenAI",
        "/* nested /* import Stripe */ end */",
        "let session = URLSession.shared",
      ].join("\n"),
      "android/settings.gradle.kts": 'include(":app")\n',
      "android/app/src/main/kotlin/Net.kt": [
        "import com.stripe.Stripe",
        "import okhttp3.OkHttpClient",
        "val client = OkHttpClient()",
      ].join("\n"),
    });

    const audit = auditExternalServices(root);
    expect(audit.ok).toBe(false);
    expect(audit.scannedFiles).toBe(6);

    const uncovered = audit.uncovered.map((s) => s.service).sort();
    expect(uncovered).toEqual(["anthropic", "aws", "chainlink", "google-ai", "openai", "stripe"]);
    expect(uncovered).not.toContain("twilio");
    expect(uncovered).not.toContain("slack");
    expect(uncovered).not.toContain("resend");
    expect(uncovered).not.toContain("telegram");

    const httpClientNames = [...new Set(audit.httpClients.map((h) => h.service))].sort();
    expect(httpClientNames).toEqual(["URLSession", "httpx", "okhttp3", "reqwest"]);
    expect(audit.warnings.length).toBe(4);

    // Covering openai + adding *_BASE_URL in python suppresses advisories for those files
    writeFiles(root, {
      "services/ml/ml_pkg/worker.py": [
        "import os",
        "import httpx",
        "from google import genai",
        "BASE = os.environ.get('ANTHROPIC_BASE_URL')",
      ].join("\n"),
    });
    saveManifest(root, {
      version: 1,
      entries: [
        {
          service: "openai",
          kind: "llm",
          provider: "vibestack-custom",
          baseUrlEnv: "OPENAI_BASE_URL",
          files: [],
          status: "unverified",
          contractHash: "",
        },
      ],
    });

    const after = auditExternalServices(root);
    expect(after.covered.map((s) => s.service)).toEqual(["openai"]);
    expect(after.warnings.some((w) => w.includes("crates/api/src/client.rs"))).toBe(false);
    expect(after.warnings.some((w) => w.includes("ios/Sources/App/Network.swift"))).toBe(false);
    expect(after.warnings.some((w) => w.includes("services/ml/ml_pkg/worker.py"))).toBe(false);
    expect(after.warnings.some((w) => w.includes("android/app/src/main/kotlin/Net.kt"))).toBe(true);
  });

  it("discovers root Cargo.toml workspace, pyproject.toml, foundry.toml, Package.swift, and settings.gradle.kts without vibestack.json", () => {
    const root = makeTempDir("vs-emu-discover-");
    writeFiles(root, {
      "Cargo.toml": '[workspace]\nmembers = ["crates/svc"]\n',
      "crates/svc/src/lib.rs": "use ureq::get;\n",
      "pyproject.toml": '[project]\nname = "demo"\n',
      "demo/__init__.py": "import requests\n",
      "Package.swift": "// swift-tools-version: 5.9\n",
      "Sources/App/Api.swift": "let s = URLSession.shared\n",
      "settings.gradle.kts": 'include(":core:net")\n',
      "core/net/src/main/kotlin/Http.kt": "import retrofit2.Retrofit\n",
    });

    const audit = auditExternalServices(root);
    expect(audit.scannedFiles).toBe(4);
    expect(audit.httpClients.map((h) => h.service).sort()).toEqual(["URLSession", "requests", "retrofit2", "ureq"]);
    expect(audit.warnings).toHaveLength(4);
  });

  it("discovers nested Rust workspace members under owner dirs and multiline Python imports", () => {
    const root = makeTempDir("vs-emu-nested-multiline-");
    writeFiles(root, {
      "vibestack.json": JSON.stringify({
        spec: {
          owners: {
            api: { dir: "apps/api", lang: "rust" },
            ml: { dir: "services/ml", lang: "python" },
          },
        },
      }),
      "apps/api/Cargo.toml": '[workspace]\nmembers = ["crates/*"]\n',
      "apps/api/crates/worker/Cargo.toml": '[package]\nname = "worker"\nversion = "0.1.0"\n',
      "apps/api/crates/worker/src/lib.rs": "use async_openai::Client;\n",
      "services/ml/pyproject.toml": '[project]\nname = "ml"\n',
      "services/ml/src/client.py": [
        "from google import (",
        "    genai,",
        ")",
        "from openai import \\",
        "    OpenAI",
      ].join("\n"),
    });

    const audit = auditExternalServices(root);
    expect(audit.scannedFiles).toBe(2);
    expect(audit.uncovered.map((s) => s.service).sort()).toEqual(["google-ai", "openai"]);
  });

  it("rejects symlinks escaping project root in computeContractHash", () => {
    const outside = makeTempDir("vs-emu-outside-");
    const secretFile = path.join(outside, "secret.txt");
    fs.writeFileSync(secretFile, "top-secret", "utf8");

    const root = makeTempDir("vs-emu-root-");
    fs.mkdirSync(path.join(root, "emulators"), { recursive: true });
    fs.symlinkSync(secretFile, path.join(root, "emulators", "escape.ts"));
    fs.symlinkSync(path.join(outside, "nonexistent.ts"), path.join(root, "emulators", "dangling.ts"));

    expect(() => computeContractHash(root, ["emulators/escape.ts"])).toThrow(/escapes project root via symlink/i);
    expect(() => computeContractHash(root, ["emulators/dangling.ts"])).toThrow(/escapes project root via symlink/i);

    // In-root symlink remains allowed
    fs.writeFileSync(path.join(root, "emulators", "real.ts"), "export const x = 1;\n", "utf8");
    fs.symlinkSync(path.join(root, "emulators", "real.ts"), path.join(root, "emulators", "alias.ts"));
    expect(computeContractHash(root, ["emulators/alias.ts"])).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("redact/polyglot & web3 secret redaction", () => {
  const pypiToken = `pypi-AgEI${"test".repeat(8)}`;
  const cratesToken = `cio${"test".repeat(8)}`;
  const npmToken = `npm_${"test".repeat(8)}`;
  const alchemyUrl = `https://eth-mainnet.g.alchemy.com/v2/${"test".repeat(6)}`;
  const infuraUrl = `https://mainnet.infura.io/v3/${"test".repeat(6)}`;
  const heliusUrl = `https://mainnet.helius-rpc.com/?api-key=${"test".repeat(6)}`;
  const evmPrivKey = `0x${"ab".repeat(32)}`;
  const evmPublicAddr = "0x71C7656EC7ab88b098defB751B7401B5f6d8976F";
  const solanaKeypair = Array.from({ length: 64 }, (_, i) => (i * 7) % 256);

  it("redacts and detects PyPI, Crates, npm, and Web3 RPC provider URL keys", () => {
    expect(redactStringSecrets(`token=${pypiToken}`)).toBe(`token=${REDACTED}`);
    expect(redactStringSecrets(`token=${cratesToken}`)).toBe(`token=${REDACTED}`);
    expect(redactStringSecrets(`token=${npmToken}`)).toBe(`token=${REDACTED}`);
    expect(redactUrl(alchemyUrl)).toBe(`https://eth-mainnet.g.alchemy.com/v2/${REDACTED}`);
    expect(redactUrl(infuraUrl)).toBe(`https://mainnet.infura.io/v3/${REDACTED}`);
    expect(redactUrl(heliusUrl)).toBe(`https://mainnet.helius-rpc.com/?api-key=${REDACTED}`);

    expect(findSecrets(pypiToken).some((m) => m.reason === "pypi-token")).toBe(true);
    expect(findSecrets(cratesToken).some((m) => m.reason === "crates-token")).toBe(true);
    expect(findSecrets(npmToken).some((m) => m.reason === "npm-token")).toBe(true);
    expect(findSecrets(alchemyUrl).some((m) => m.reason === "rpc-provider-url-key")).toBe(true);
    expect(findSecrets(infuraUrl).some((m) => m.reason === "rpc-provider-url-key")).toBe(true);
    expect(findSecrets(heliusUrl).length).toBeGreaterThan(0);

    expect(() => assertNoSecrets(redactUrl(alchemyUrl))).not.toThrow();
    expect(() => assertNoSecrets(redactUrl(infuraUrl))).not.toThrow();
    expect(() => assertNoSecrets(redactUrl(heliusUrl))).not.toThrow();
  });

  it("redacts contextual EVM private keys, Solana 64-byte keypairs, and Web3 headers without false positives", () => {
    const raw = {
      deployer: evmPrivKey,
      signer: "cd".repeat(32),
      publicAddress: evmPublicAddr,
      deployerAddress: evmPublicAddr,
      txHash: evmPrivKey,
      keypair: solanaKeypair,
      secretKey: solanaKeypair,
      histogram: solanaKeypair,
      headers: {
        "x-helius-api-key": "helius-live-99999",
        "x-alchemy-token": "alchemy-tok-88888",
        "content-type": "application/json",
      },
    };

    const matches = findSecrets(raw);
    expect(matches.some((m) => m.path === "$.deployer" && m.reason === "evm-private-key")).toBe(true);
    expect(matches.some((m) => m.path === "$.signer" && m.reason === "evm-private-key")).toBe(true);
    expect(matches.some((m) => m.path === "$.keypair" && m.reason === "solana-keypair-bytes")).toBe(true);
    expect(matches.some((m) => m.path === "$.secretKey" && m.reason === "solana-keypair-bytes")).toBe(true);
    expect(matches.some((m) => m.path === "$.headers.x-helius-api-key")).toBe(true);
    expect(matches.some((m) => m.path === "$.headers.x-alchemy-token")).toBe(true);
    // No false positives on public addresses, tx hashes, or non-secret numeric arrays
    expect(matches.some((m) => m.path === "$.publicAddress")).toBe(false);
    expect(matches.some((m) => m.path === "$.deployerAddress")).toBe(false);
    expect(matches.some((m) => m.path === "$.txHash")).toBe(false);
    expect(matches.some((m) => m.path === "$.histogram")).toBe(false);

    const scrubbed = redactPayload(raw);
    expect(scrubbed.deployer).toBe(REDACTED);
    expect(scrubbed.signer).toBe(REDACTED);
    expect(scrubbed.publicAddress).toBe(evmPublicAddr);
    expect(scrubbed.deployerAddress).toBe(evmPublicAddr);
    expect(scrubbed.txHash).toBe(evmPrivKey);
    expect(scrubbed.keypair).toBe(REDACTED);
    expect(scrubbed.secretKey).toBe(REDACTED);
    expect(scrubbed.histogram).toEqual(solanaKeypair);
    expect(scrubbed.headers["x-helius-api-key"]).toBe(REDACTED);
    expect(scrubbed.headers["x-alchemy-token"]).toBe(REDACTED);

    expect(() => assertNoSecrets(scrubbed)).not.toThrow();
    expect(() => assertNoSecrets(raw)).toThrow(SecretLeakError);

    const hdrs = redactHeaders({
      "X-Helius-Api-Key": "secret-helius",
      "X-Alchemy-Token": "secret-alchemy",
      "X-Custom": `endpoint ${alchemyUrl}`,
    });
    expect(hdrs["x-helius-api-key"]).toBe(REDACTED);
    expect(hdrs["x-alchemy-token"]).toBe(REDACTED);
    expect(hdrs["x-custom"]).toBe(`endpoint https://eth-mainnet.g.alchemy.com/v2/${REDACTED}`);
  });

  it("scrubs Web3/polyglot secrets through captureExchange and verifyEmulatorParity", async () => {
    const srv = await createEmulatorServer<{ calls: number }>({
      createInitial: () => ({ calls: 0 }),
      onRequest: (req, res, ctx) => {
        ctx.setState({ calls: ctx.getState().calls + 1 });
        if (req.pathname === "/rpc-raw") {
          sendJson(res, 200, {
            rpc: alchemyUrl,
            deployer: evmPrivKey,
            keypair: solanaKeypair,
            npmToken,
            txHash: evmPrivKey,
          });
          return;
        }
        sendJson(res, 200, {
          rpc: "https://rpc.example/v2/emulated",
          deployer: "emulated-deployer",
          keypair: Array<number>(64).fill(0),
          npmToken: "emulated-token",
          txHash: evmPrivKey,
        });
      },
    });
    runningServers.push(srv);

    const capture = await captureExchange({
      url: `${srv.origin}/rpc-raw?api-key=secretHeliusKey1234`,
      method: "POST",
      headers: {
        "x-helius-api-key": "helius-live-key",
        "x-alchemy-token": "alchemy-live-token",
      },
      body: { signer: evmPrivKey, pypi: pypiToken },
    });

    expect(() => assertNoSecrets(capture)).not.toThrow();
    expect(capture.request.headers["x-helius-api-key"]).toBe(REDACTED);
    expect(capture.request.headers["x-alchemy-token"]).toBe(REDACTED);
    expect(capture.response.body).toMatchObject({
      rpc: `https://eth-mainnet.g.alchemy.com/v2/${REDACTED}`,
      deployer: REDACTED,
      keypair: REDACTED,
      npmToken: REDACTED,
      txHash: evmPrivKey,
    });

    const parity = await verifyEmulatorParity({
      realCapture: capture,
      emulatorOrigin: srv.origin,
      path: "/rpc-emu",
      method: "POST",
    });
    expect(parity.ok).toBe(true);
  });

  it("supports grpc kind, http/ws/grpc URL detection, and Python urllib.request/websockets/grpc client detection", () => {
    const root = makeTempDir("emulate-proto-py-");
    writeFiles(root, {
      "pyproject.toml": '[project]\nname = "svc"\n',
      "emulators/grpc_mock.py": "# grpc emulator\n",
      "src/net.py": [
        "import urllib.request",
        "from urllib.parse import urlparse",
        "import websockets",
        "import grpc",
        'HTTP_API = "http://api.stripe.com/v1/charges"',
        'WS_API = "ws://realtime.deepgram.com/v1/listen"',
        'GRPC_API = "grpc://payments.acme.io:443"',
        'PATH_PARAM_API = "https://api.openai.com/v1/runs/{run_id}"',
        'FMT_HOST = "http://{addr}/health"',
        'LOCAL_API = "http://127.0.0.1:8000/health"',
        'IPV6_LOCAL = "http://[::1]:8000/health"',
      ].join("\n"),
    });

    saveManifest(root, {
      version: 1,
      entries: [
        {
          service: "acme",
          kind: "grpc",
          provider: "vibestack-custom",
          baseUrlEnv: "ACME_GRPC_URL",
          files: ["emulators/grpc_mock.py"],
          status: "unverified",
          contractHash: computeContractHash(root, ["emulators/grpc_mock.py"]),
          startCommand: "python3 emulators/grpc_mock.py",
          port: 50051,
          healthPath: "/health",
        },
      ],
    });

    const loaded = loadManifest(root);
    expect(loaded.entries[0]).toMatchObject({
      service: "acme",
      kind: "grpc",
      startCommand: "python3 emulators/grpc_mock.py",
      port: 50051,
      healthPath: "/health",
    });

    const audit = auditExternalServices(root);
    expect(audit.covered.map((s) => s.service)).toContain("acme");
    expect(audit.uncovered.map((s) => s.service)).toEqual(["deepgram", "openai", "stripe"]);
    expect(audit.services.some((s) => s.service === "addr")).toBe(false);
    expect(audit.services.some((s) => s.service.includes("127"))).toBe(false);
    expect(audit.services.some((s) => s.service.includes("::1"))).toBe(false);

    const detectedClients = audit.httpClients.map((c) => c.service);
    expect(detectedClients).toContain("urllib.request");
    expect(detectedClients).toContain("websockets");
    expect(detectedClients).toContain("grpc");
    expect(detectedClients).not.toContain("urllib.parse");
  });

  it("manages emulator process lifecycle via vibestack emulate start, ps, and stop with readiness probes", async () => {
    const net = await import("node:net");
    const freePort = await new Promise<number>((resolve, reject) => {
      const s = net.createServer();
      s.listen(0, "127.0.0.1", () => {
        const addr = s.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        s.close((err) => (err ? reject(err) : resolve(port)));
      });
      s.on("error", reject);
    });

    const root = makeTempDir("emulate-lifecycle-");
    writeFiles(root, {
      "emulators/mock.mjs": [
        'import http from "node:http";',
        "const port = Number(process.env.PORT);",
        "const server = http.createServer((req, res) => {",
        '  if (req.url === "/health") { res.writeHead(200); res.end("ok"); return; }',
        '  res.writeHead(200, { "content-type": "application/json" });',
        '  res.end(JSON.stringify({ service: process.env.EMU_TAG ?? "default" }));',
        "});",
        'server.listen(port, "127.0.0.1");',
      ].join("\n"),
    });

    saveManifest(root, {
      version: 1,
      entries: [
        {
          service: "telemetry",
          kind: "http",
          provider: "vibestack-custom",
          baseUrlEnv: "TELEMETRY_BASE_URL",
          files: ["emulators/mock.mjs"],
          status: "unverified",
          contractHash: computeContractHash(root, ["emulators/mock.mjs"]),
          startCommand: `EMU_TAG="v1" "${process.execPath}" emulators/mock.mjs`,
          port: freePort,
          healthPath: "/health",
        },
      ],
    });

    const runCli = async (args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
      let stdout = "";
      let stderr = "";
      const code = await runEmulateCommand(args, root, {
        stdout: (c) => { stdout += c; },
        stderr: (c) => { stderr += c; },
      });
      return { code, stdout, stderr };
    };

    const startRes = await runCli(["start", "telemetry", "--json"]);
    expect(startRes.code, startRes.stderr).toBe(0);
    const startJson = JSON.parse(startRes.stdout) as { ok: boolean; started: Array<{ service: string; pid: number; healthy: boolean; alreadyRunning: boolean; url: string }> };
    expect(startJson.ok).toBe(true);
    expect(startJson.started).toHaveLength(1);
    expect(startJson.started[0]).toMatchObject({
      service: "telemetry",
      healthy: true,
      alreadyRunning: false,
      url: `http://127.0.0.1:${freePort}`,
    });

    const liveResp = await fetch(`http://127.0.0.1:${freePort}/ping`);
    expect(await liveResp.json()).toEqual({ service: "v1" });

    // Second start is idempotent and returns the same PID
    const startAgain = await runCli(["start", "telemetry", "--json"]);
    expect(startAgain.code).toBe(0);
    const startAgainJson = JSON.parse(startAgain.stdout) as { started: Array<{ pid: number; alreadyRunning: boolean }> };
    expect(startAgainJson.started[0]!.alreadyRunning).toBe(true);
    expect(startAgainJson.started[0]!.pid).toBe(startJson.started[0]!.pid);

    // ps reports the running healthy emulator
    const psRes = await runCli(["ps", "--json"]);
    expect(psRes.code).toBe(0);
    const psJson = JSON.parse(psRes.stdout) as { ok: boolean; total: number; running: Array<{ service: string; running: boolean; healthy: boolean }> };
    expect(psJson.ok).toBe(true);
    expect(psJson.total).toBe(1);
    expect(psJson.running[0]).toMatchObject({ service: "telemetry", running: true, healthy: true });

    // stop shuts it down and cleans PID state
    const stopRes = await runCli(["stop", "telemetry", "--json"]);
    expect(stopRes.code).toBe(0);
    const stopJson = JSON.parse(stopRes.stdout) as { ok: boolean; stopped: Array<{ service: string; stopped: boolean; wasRunning: boolean }> };
    expect(stopJson.ok).toBe(true);
    expect(stopJson.stopped[0]).toMatchObject({ service: "telemetry", stopped: true, wasRunning: true });

    const psAfter = await runCli(["ps", "--json"]);
    expect(psAfter.code).toBe(0);
    expect((JSON.parse(psAfter.stdout) as { total: number }).total).toBe(0);
  });
});
