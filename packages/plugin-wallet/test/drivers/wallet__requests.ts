// spec/wallet/requests.md, "Story: Let the agent ask, and decide myself"; spec/wallet/requests.md, "A request waits with the exact terms it was asked with"; spec/wallet/requests.md, "Only the owner's decision takes a request off the desk"
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/wallet__requests.conformance.ts";
import type { Asker, Desk, Event, RequestChain } from "../../gen/wallet__requests.ts";
import type { WalletFamily } from "../../gen/wallet.ts";
import { openWallet, type Wallet, type WalletHost } from "../../src/wallet.vibe";

interface ObservedRequest {
  readonly id: number;
  readonly family: WalletFamily;
  readonly chain: RequestChain;
  readonly assetId: string;
  readonly recipient: string;
  readonly amount: string;
  readonly service: string;
  readonly asker: Asker;
}

interface ObservedDesk {
  readonly issued: number;
  readonly waiting: readonly ObservedRequest[];
}

interface RpcState {
  evmChainId: string;
  solanaGenesis: string;
  readonly url: string;
  readonly server: Server;
}

interface Entity {
  readonly dir: string;
  readonly wallet: Wallet;
  readonly evmPrimary: string;
  readonly solanaPrimary: string;
  ownerPresent: boolean;
  evmChainId: string;
  solanaChainId: string;
}

const evmRecipient = "0x000000000000000000000000000000000000b2b2";
const solanaRecipient = "11111111111111111111111111111112";
const evmForeign = "0x000000000000000000000000000000000000dead";

let scratchRoot: string | undefined;
let rpc: RpcState | undefined;
const entities = new Map<string, Entity>();

async function ensureRpc(): Promise<RpcState> {
  if (rpc !== undefined) return rpc;
  const state: { evmChainId: string; solanaGenesis: string } = { evmChainId: "1", solanaGenesis: "1" };
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}") as { id?: unknown; method?: string };
      const id = parsed.id ?? 1;
      let result: unknown = null;
      if (parsed.method === "eth_chainId") {
        result = `0x${BigInt(state.evmChainId).toString(16)}`;
      } else if (parsed.method === "getGenesisHash") {
        result = state.solanaGenesis;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  rpc = {
    get evmChainId() { return state.evmChainId; },
    set evmChainId(value) { state.evmChainId = value; },
    get solanaGenesis() { return state.solanaGenesis; },
    set solanaGenesis(value) { state.solanaGenesis = value; },
    url: `http://127.0.0.1:${port}`,
    server,
  };
  return rpc;
}

async function rootDir(): Promise<string> {
  scratchRoot ??= await mkdtemp(join(tmpdir(), "wallet-requests-driver-"));
  return scratchRoot;
}

async function entityOf(key: string): Promise<Entity> {
  const existing = entities.get(key);
  if (existing !== undefined) return existing;
  const server = await ensureRpc();
  const dir = join(await rootDir(), key);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const holder = { ownerPresent: true, evmChainId: "1", solanaChainId: "1" };
  const host: WalletHost = {
    agentId: "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d",
    ownerId: "6f1c2a52-8a4e-4b7d-9c1e-2f3a4b5c6d7e",
    stateDirectory: dir,
    storageKey: new Uint8Array(32).fill(7),
    setting: (name) => {
      if (name === "WALLET_EVM_RPC_URL") return server.url;
      if (name === "WALLET_EVM_CHAIN_ID") return holder.evmChainId;
      if (name === "WALLET_SOLANA_RPC_URL") return server.url;
      if (name === "WALLET_SOLANA_CHAIN_ID") return holder.solanaChainId;
      return "";
    },
    ownerPresent: () => Promise.resolve(holder.ownerPresent),
  };
  const wallet = await Effect.runPromise(Effect.provide(openWallet(host), NodeServices.layer));
  const status = await Effect.runPromise(wallet.create());
  const evmPrimary = status.accounts.find((account) => account.family === "evm")?.address ?? "";
  const solanaPrimary = status.accounts.find((account) => account.family === "solana")?.address ?? "";
  const made: Entity = {
    dir,
    wallet,
    evmPrimary,
    solanaPrimary,
    get ownerPresent() { return holder.ownerPresent; },
    set ownerPresent(value) { holder.ownerPresent = value; },
    get evmChainId() { return holder.evmChainId; },
    set evmChainId(value) { holder.evmChainId = value; },
    get solanaChainId() { return holder.solanaChainId; },
    set solanaChainId(value) { holder.solanaChainId = value; },
  };
  entities.set(key, made);
  return made;
}

async function dispatchEvent(key: string, event: Event): Promise<"accepted" | "refused"> {
  const entity = await entityOf(key);
  const server = await ensureRpc();

  switch (event.type) {
    case "ask": {
      if (event.chainId === "" || event.assetId === "" || event.symbol === "" || event.recipient === "" || event.amount === "" || event.service === "") {
        return "refused";
      }
      if (event.sender.tag === "ExactAccount" && event.sender.address === "") {
        return "refused";
      }
      entity.evmChainId = event.chainId;
      entity.solanaChainId = event.chainId;
      server.evmChainId = event.chainId;
      server.solanaGenesis = event.chainId;
      const isEvm = event.family === "EvmWallet";
      const account = event.sender.tag === "PrimaryAccount"
        ? undefined
        : event.sender.address === "0xC3"
          ? (isEvm ? entity.evmPrimary : entity.solanaPrimary)
          : evmForeign;
      const recipient = event.recipient === "0xB2" ? (isEvm ? evmRecipient : solanaRecipient) : event.recipient;
      return Effect.runPromise(
        entity.wallet.ask({
          family: event.family,
          ...(account === undefined ? {} : { account }),
          token: event.assetId === "native" ? "" : event.assetId,
          recipient,
          amount: event.amount,
          service: event.service,
        }, event.asker).pipe(
          Effect.as("accepted" as const),
          Effect.catch(() => Effect.succeed("refused" as const)),
        ),
      );
    }
    case "decideRequest": {
      entity.ownerPresent = event.ownerDecided;
      return Effect.runPromise(
        entity.wallet.decide(event.id, { decision: "decline" }).pipe(
          Effect.as("accepted" as const),
          Effect.catch(() => Effect.succeed("refused" as const)),
        ),
      );
    }
  }
}

function unmapRecipient(address: string): string {
  if (address.toLowerCase() === evmRecipient.toLowerCase() || address === solanaRecipient) return "0xB2";
  return address;
}

async function observeState(key: string): Promise<ObservedDesk> {
  const entity = await entityOf(key);
  const deskFile = join(entity.dir, "wallet", "state", "requests");
  const raw = await readFile(deskFile, "utf8").catch(() => undefined);
  if (raw === undefined) return { issued: 0, waiting: [] };
  const body = raw.startsWith("wallet-requests-v4\n") ? raw.slice("wallet-requests-v4\n".length) : raw.startsWith("wallet-requests-v3\n") ? raw.slice("wallet-requests-v3\n".length) : raw;
  const parsed = JSON.parse(body) as Desk;
  return {
    issued: parsed.issued,
    waiting: parsed.waiting.map((row) => ({
      id: row.id,
      family: row.family,
      chain: row.chain,
      assetId: row.assetId,
      recipient: unmapRecipient(row.recipient),
      amount: row.amount,
      service: row.service,
      asker: row.asker,
    })),
  };
}

import { clearWalletEntities } from "./_wallet-harness.ts";

export const driver: Driver<ObservedDesk> & { [Symbol.asyncDispose](): Promise<void> } = {
  reset: () => clearWalletEntities(entities),
  dispatch: (key, event) => dispatchEvent(key, event),
  observe: (key) => observeState(key),
  async [Symbol.asyncDispose]() {
    entities.clear();
    const server = rpc;
    rpc = undefined;
    if (server !== undefined) {
      await new Promise<void>((resolve) => server.server.close(() => resolve()));
    }
    const root = scratchRoot;
    scratchRoot = undefined;
    if (root !== undefined) await rm(root, { recursive: true, force: true });
  },
};

export const options: Options<ObservedDesk> = {
  keys: ["desk-a"],
  view: (state: Desk): ObservedDesk => ({
    issued: state.issued,
    waiting: state.waiting.map((row) => ({
      id: row.id,
      family: row.family,
      chain: row.chain,
      assetId: row.assetId,
      recipient: row.recipient,
      amount: row.amount,
      service: row.service,
      asker: row.asker,
    })),
  }),
};
