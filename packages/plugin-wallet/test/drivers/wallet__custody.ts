// spec/wallet/custody.md, "Story: Hold my own keys on my device"; spec/wallet/custody.md, "Only the owner makes the wallet, once, with an account for each family"; spec/wallet/custody.md, "The owner switches the wallet off and on, and off means nothing is read or signed"
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/wallet__custody.conformance.ts";
import type { Custody, Event } from "../../gen/wallet__custody.ts";
import { openWallet, type WalletHost } from "../../src/wallet.vibe";

interface ObservedCustody {
  readonly held: boolean;
  readonly hasEvmAccount: boolean;
  readonly hasSolanaAccount: boolean;
  readonly on: boolean;
}

interface Entity {
  readonly dir: string;
  ownerPresent: boolean;
  sealed: boolean;
}

let scratchRoot: string | undefined;
const entities = new Map<string, Entity>();

async function rootDir(): Promise<string> {
  scratchRoot ??= await mkdtemp(join(tmpdir(), "wallet-custody-driver-"));
  return scratchRoot;
}

async function entityOf(key: string): Promise<Entity> {
  const existing = entities.get(key);
  if (existing !== undefined) return existing;
  const dir = join(await rootDir(), key);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const made: Entity = { dir, ownerPresent: true, sealed: true };
  entities.set(key, made);
  return made;
}

async function walletFor(entity: Entity) {
  const host: WalletHost = {
    agentId: "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d",
    ownerId: "6f1c2a52-8a4e-4b7d-9c1e-2f3a4b5c6d7e",
    stateDirectory: entity.dir,
    storageKey: entity.sealed ? new Uint8Array(32).fill(7) : undefined,
    setting: () => "",
    ownerPresent: () => Promise.resolve(entity.ownerPresent),
  };
  return Effect.runPromise(Effect.provide(openWallet(host), NodeServices.layer));
}

async function dispatchEvent(key: string, event: Event, by?: unknown): Promise<"accepted" | "refused"> {
  const entity = await entityOf(key);
  entity.ownerPresent = by === "Owner";

  switch (event.type) {
    case "adopt": {
      if (event.evmAccount === "" || event.solanaAccount === "") return "refused";
      entity.sealed = event.sealed;
      const wallet = await walletFor(entity);
      const before = await Effect.runPromise(wallet.status());
      if (before.custody !== "none") return "refused";
      return Effect.runPromise(
        wallet.create().pipe(Effect.as("accepted" as const), Effect.catch(() => Effect.succeed("refused" as const))),
      );
    }
    case "switchWallet": {
      const wallet = await walletFor(entity);
      const before = await Effect.runPromise(wallet.status());
      if (before.custody === "none") return "refused";
      const currentlyOn = before.custody !== "off";
      if (currentlyOn === event.wanted) return "refused";
      return Effect.runPromise(
        wallet.switchTo(event.wanted).pipe(Effect.as("accepted" as const), Effect.catch(() => Effect.succeed("refused" as const))),
      );
    }
  }
}

async function observeState(key: string): Promise<ObservedCustody> {
  const entity = await entityOf(key);
  const wallet = await walletFor(entity);
  const status = await Effect.runPromise(wallet.status());
  const held = status.custody !== "none";
  const evm = status.accounts.find((account) => account.family === "evm")?.address ?? "";
  const solana = status.accounts.find((account) => account.family === "solana")?.address ?? "";
  return {
    held,
    hasEvmAccount: evm !== "",
    hasSolanaAccount: solana !== "",
    on: held && status.custody !== "off",
  };
}

export const driver: Driver<ObservedCustody> & { [Symbol.asyncDispose](): Promise<void> } = {
  async reset() {
    for (const entity of entities.values()) {
      await rm(entity.dir, { recursive: true, force: true });
    }
    entities.clear();
  },
  dispatch: (key, event, by) => dispatchEvent(key, event, by),
  observe: (key) => observeState(key),
  async [Symbol.asyncDispose]() {
    entities.clear();
    const root = scratchRoot;
    scratchRoot = undefined;
    if (root !== undefined) await rm(root, { recursive: true, force: true });
  },
};

export const options: Options<ObservedCustody> = {
  keys: ["device-a"],
  view: (state: Custody): ObservedCustody => ({
    held: state.held,
    hasEvmAccount: state.evmAccount !== "",
    hasSolanaAccount: state.solanaAccount !== "",
    on: state.on,
  }),
};
