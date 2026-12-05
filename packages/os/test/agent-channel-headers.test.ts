// spec/os/agentService/channel.md, "Only the device headers and client id the runtime client carries cross the channel"; spec/os/agentService/channel.md, "Story: Ask the agent only on the routes my app allows"
import { execFileSync } from "node:child_process";
import { beforeAll, describe, expect, it } from "vitest";
import { orgJsonAdapterClasspath } from "./drivers/jvm-adapter.ts";
import { androidTools } from "./support/android-tools.ts";

const javaTool = (name: string) => process.env.JAVA_HOME ? `${process.env.JAVA_HOME}/bin/${name}` : name;

async function journey(): Promise<ReadonlyMap<string, unknown>> {
  const main = "ai.eliza.os.agent.NativeHeadersJourney";
  const out = execFileSync(javaTool("java"), ["-cp", await orgJsonAdapterClasspath(main), main], { encoding: "utf8", timeout: 120_000 });
  const lines = out.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { step: string; value: unknown });
  return new Map(lines.map((line) => [line.step, line.value]));
}

it('A native caller uses its allowed route and device headers on a plain JDK (spec/os/agentService/channel.md, "Only the device headers and client id the runtime client carries cross the channel")', async () => {
  const main = "ai.eliza.os.agent.NativeAsk";
  const output = execFileSync(javaTool("java"), ["-cp", await orgJsonAdapterClasspath(main), main], { encoding: "utf8", timeout: 120_000 });
  expect(JSON.parse(output)).toEqual({
    described: { "x-eliza-device-id": "device-1", "x-eliza-device-key": "a".repeat(64), "x-eliza-device-capabilities": "notes.query.v1" },
    credential: "ROUTE_REFUSED",
    bare: {},
  });
}, 180_000);

const tools = androidTools();
const skipped = tools.kind === "missing" ? tools.reason : null;

describe.skipIf(skipped !== null)(`Only the device headers and client id the runtime client carries cross the channel${skipped === null ? "" : ` (skipped: AgentSocketClient compiles against android.jar; ${skipped})`}`, () => {
  let steps: ReadonlyMap<string, unknown>;
  beforeAll(async () => { steps = await journey(); }, 180_000);

  it("carries a native caller's device headers and client id to the agent's socket with lowercase names", () => {
    expect(steps.get("opened")).toBe(true);
    expect(steps.get("device-status")).toBe(201);
    expect(steps.get("device-method")).toBe("http_request");
    expect(steps.get("device-headers")).toEqual({
      authorization: "Bearer root-token-for-the-journey",
      "content-type": "application/json",
      "x-elizaos-client-id": "phone-client-1",
      "x-eliza-device-id": "device-1",
      "x-eliza-device-capabilities": "sms,call",
      "x-eliza-device-key": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    });
  });

  it("carries them on a native stream as well", () => {
    expect(steps.get("stream-outcome")).toBe("END");
    expect(steps.get("stream-method")).toBe("http_request_stream");
    expect(steps.get("stream-headers")).toEqual({
      authorization: "Bearer root-token-for-the-journey",
      "content-type": "application/json",
      "x-elizaos-client-id": "phone-client-1",
    });
  });

  it("keeps a native call that names no headers to the service's own", () => {
    expect(steps.get("plain-status")).toBe(201);
    expect(steps.get("plain-headers")).toEqual({ authorization: "Bearer root-token-for-the-journey", "content-type": "application/json" });
    expect(steps.get("null-headers-status")).toBe(201);
    expect(steps.get("null-headers")).toEqual({ authorization: "Bearer root-token-for-the-journey", "content-type": "application/json" });
  });

  it("refuses a native call naming a header the client would not carry before any I/O", () => {
    expect(steps.get("credential-status")).toBe("ROUTE_REFUSED");
    expect(steps.get("authorization-status")).toBe("ROUTE_REFUSED");
    expect(steps.get("short-key-status")).toBe("ROUTE_REFUSED");
    expect(steps.get("unprintable-status")).toBe("ROUTE_REFUSED");
    expect(steps.get("too-many-status")).toBe("TOO_LARGE");
    expect(steps.get("refused-stream-outcome")).toBe("ROUTE_REFUSED");
    expect(steps.get("refused-frames-sent")).toBe(0);
  });

  it('carries a Wallet export proof only to the native caller\'s socket (spec/os/agentService/channel.md, "A call is refused before any I/O unless the agent is serving, its id is free and its list admits it")', () => {
    expect(Object.fromEntries([...steps].filter(([step]) => step.startsWith("wallet-")))).toEqual({
      "wallet-renderer": "ROUTE_REFUSED",
      "wallet-renderer-frames": 0,
      "wallet-native": 201,
      "wallet-native-proof": "bfafb550430aac97032382144252743cad00b51a38d76bad79ad1aea8eeb8cbb",
    });
  });

  it('sends scheduled Messages review calls through the native channel only (spec/os/agentService/channel.md, "A call is refused before any I/O unless the agent is serving, its id is free and its list admits it")', () => {
    expect(Object.fromEntries([...steps].filter(([step]) => step.startsWith("messages-")))).toEqual({
      "messages-prepare-renderer": "ROUTE_REFUSED",
      "messages-prepare-renderer-frames": 0,
      "messages-prepare-native": 201,
      "messages-commit-renderer": "ROUTE_REFUSED",
      "messages-commit-renderer-frames": 0,
      "messages-commit-native": 201,
    });
  });

  it('admits wallet import review and confirmation only on the native socket and reads the result with a fresh approval after restart (spec/os/agentService/channel.md, "A call is refused before any I/O unless the agent is serving, its id is free and its list admits it"; spec/wallet/custody.md, "A native owner can recover an exact durable import result")', () => {
    expect(Object.fromEntries([...steps].filter(([step]) => step.startsWith("import-")))).toEqual({
      "import-evm-renderer-preview": "ROUTE_REFUSED",
      "import-evm-renderer-preview-frames": 0,
      "import-evm-native-preview": 201,
      "import-evm-native-digest": "06602bc96a814dd4e96bae8d713d83880f0a68e564cfc54b4d4e0b8e995e25d6",
      "import-evm-native-proof": "c32a77a0db36cc778d044545e2bab610341bcb21e3f2fb47efe46ddf76a99b36",
      "import-solana-renderer-preview": "ROUTE_REFUSED",
      "import-solana-renderer-preview-frames": 0,
      "import-solana-native-preview": 201,
      "import-solana-native-digest": "619dd2de18a3e6e1d08e4647d8763197c9047ac4e7a77bb4d8e86f02432a730a",
      "import-solana-native-proof": "547d71bb4f6f860131a84be6323c202215117f8a488d101ca000f6596d3eac76",
      "import-commit-renderer": "ROUTE_REFUSED",
      "import-commit-renderer-frames": 0,
      "import-commit-native": 201,
      "import-commit-proof": "6a9fe5bd87738eb5b2cc8fbde5e98cfdcc7e60ca043a24f8959390f1de2c8b5d",
      "import-cancel-renderer": "ROUTE_REFUSED",
      "import-cancel-renderer-frames": 0,
      "import-cancel-native": 201,
      "import-cancel-proof": "d573a5bb13401164469a0a052c005e3ae6ea908896a29cfc611b1802387aeaeb",
      "import-recover-renderer": "ROUTE_REFUSED",
      "import-recover-renderer-frames": 0,
      "import-recover-native": 201,
      "import-recover-proof": "2c6035612880317120b1df6636c97f3c3e300faf0bd3f395d20f5edb5d723218",
      "import-old-launch-retired": true,
      "import-between-launches": "NOT_READY",
      "import-between-launches-frames": 0,
      "import-new-launch-opened": true,
      "import-restart-renderer": "ROUTE_REFUSED",
      "import-restart-native": 201,
      "import-restart-frames": 1,
      "import-restart-token": "Bearer restarted-token-for-the-journey",
      "import-restart-body": {
        action: "recover",
        previewId: "675a4305-9f43-4a99-9078-36b76e52dea5",
        family: "evm",
        address: "0x" + "A".repeat(40),
        keyDigest: "06602bc96a814dd4e96bae8d713d83880f0a68e564cfc54b4d4e0b8e995e25d6",
        requestId: "e88f197d-179d-4aff-88d5-fc02b9bd765b",
        expiresAt: 50_000,
        proof: "e0f9f4af942c7685af687ffd726d589841200df7a788864c013fa847f5cb28d6",
      },
    });
  });
});
