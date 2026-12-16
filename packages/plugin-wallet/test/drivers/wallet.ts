// spec/wallet/index.md, "Story: Preview an exact wallet operation before executing it"; spec/wallet/index.md, "Story: Recover the real outcome of an on-chain operation"; spec/wallet/index.md, "An approval and fresh quote belong to the same operation"; spec/wallet/index.md, "A submitted operation retains one durable binding through reconciliation"
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Clock, Deferred, Effect, Fiber } from "effect";
import type { Driver, Options } from "../../gen/wallet.conformance.ts";
import type { Event, WalletIntent, WalletPhase, WalletRun } from "../../gen/wallet.ts";
import { prepareWalletOperationRun, type RemoteSignerBackend } from "../../src/operations.vibe";
import { openWallet, type Wallet, type WalletHost } from "../../src/wallet.vibe";

interface ObservedRun {
  readonly phase: WalletPhase;
  readonly intent: WalletIntent;
  readonly quoteUntil: number;
  readonly operationRef: string;
}

type StageGate =
  | { readonly kind: "idle" }
  | { readonly kind: "approved"; readonly onPreflight: Deferred.Deferred<void>; readonly preflight: Deferred.Deferred<boolean> }
  | { readonly kind: "signing"; readonly onSign: Deferred.Deferred<void>; readonly sign: Deferred.Deferred<{ readonly ok: boolean; readonly ref: string }> }
  | { readonly kind: "inflight"; readonly onBroadcast: Deferred.Deferred<void>; readonly broadcast: Deferred.Deferred<boolean> };

interface Entity {
  readonly dir: string;
  readonly wallet: Wallet;
  readonly clock: Clock.Clock;
  now: number;
  chainId: string;
  phase: WalletPhase;
  intent: WalletIntent;
  quoteUntil: number;
  operationRef: string;
  realIntentId: string;
  realCommitment: string;
  gate: StageGate;
  fiber: Fiber.Fiber<unknown, unknown> | undefined;
}

const emptyIntent: WalletIntent = {
  intentId: "",
  commitment: "",
  account: "",
  chainId: "",
  family: "EvmWallet",
  backend: "LocalSigner",
  operation: "AssetTransfer",
  intentMode: "WalletQuote",
};

const syntheticHash = `0x${"a".repeat(64)}`;

let scratchRoot: string | undefined;
const entities = new Map<string, Entity>();

function makeClock(holder: { now: number }): Clock.Clock {
  return {
    currentTimeMillisUnsafe: () => holder.now,
    currentTimeMillis: Effect.sync(() => holder.now),
    currentTimeNanosUnsafe: () => BigInt(holder.now) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(holder.now) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => BigInt(holder.now) * 1_000_000n,
    monotonicTimeNanos: Effect.sync(() => BigInt(holder.now) * 1_000_000n),
    sleep: () => Effect.void,
  };
}

async function rootDir(): Promise<string> {
  scratchRoot ??= await mkdtemp(join(tmpdir(), "wallet-run-driver-"));
  return scratchRoot;
}

async function createEntity(key: string): Promise<Entity> {
  const dir = join(await rootDir(), key);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const holder: { now: number; chainId: string; gate: StageGate } = { now: 1, chainId: "chain", gate: { kind: "idle" } };
  const clock = makeClock(holder);

  const remoteSigner: RemoteSignerBackend = {
    backend: "RemoteSigner",
    account: () => Promise.resolve("acct"),
    preflight: async () => {
      if (holder.gate.kind !== "approved") return { allowed: false, reason: "unexpected preflight" };
      const current = holder.gate;
      await Effect.runPromise(Deferred.succeed(current.onPreflight, undefined));
      const allow = await Effect.runPromise(Deferred.await(current.preflight));
      return { allowed: allow };
    },
    quote: () => Promise.resolve({ maximumFee: "1" }),
    sign: async () => {
      if (holder.gate.kind !== "signing") throw new Error("unexpected sign");
      const current = holder.gate;
      await Effect.runPromise(Deferred.succeed(current.onSign, undefined));
      const decision = await Effect.runPromise(Deferred.await(current.sign));
      if (!decision.ok) throw new Error("sign refused");
      return {
        operationRef: syntheticHash,
        broadcast: async () => {
          if (holder.gate.kind !== "inflight") return;
          const inflight = holder.gate;
          await Effect.runPromise(Deferred.succeed(inflight.onBroadcast, undefined));
          const ok = await Effect.runPromise(Deferred.await(inflight.broadcast));
          if (!ok) throw new Error("broadcast uncertain");
        },
      };
    },
    receipt: () => Promise.resolve("confirmed"),
  };

  const host: WalletHost = {
    agentId: "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d",
    ownerId: "6f1c2a52-8a4e-4b7d-9c1e-2f3a4b5c6d7e",
    stateDirectory: dir,
    storageKey: new Uint8Array(32).fill(7),
    setting: (name) => {
      if (name === "WALLET_EVM_RPC_URL" || name === "WALLET_SOLANA_RPC_URL") return "http://127.0.0.1:1";
      if (name === "WALLET_EVM_CHAIN_ID" || name === "WALLET_SOLANA_CHAIN_ID") return holder.chainId;
      return "";
    },
    ownerPresent: () => Promise.resolve(true),
    remoteSigner,
  };

  const wallet = await Effect.runPromise(
    Effect.provide(openWallet(host), NodeServices.layer).pipe(Effect.provideService(Clock.Clock, clock)),
  );
  await Effect.runPromise(wallet.create().pipe(Effect.provideService(Clock.Clock, clock)));
  return {
    dir,
    wallet,
    clock,
    get now() { return holder.now; },
    set now(value) { holder.now = value; },
    get chainId() { return holder.chainId; },
    set chainId(value) { holder.chainId = value; },
    get gate() { return holder.gate; },
    set gate(value) { holder.gate = value; },
    phase: "WalletIdle",
    intent: emptyIntent,
    quoteUntil: 0,
    operationRef: "",
    realIntentId: "",
    realCommitment: "",
    fiber: undefined,
  };
}

async function entityOf(key: string): Promise<Entity> {
  const existing = entities.get(key);
  if (existing !== undefined) return existing;
  const made = await createEntity(key);
  entities.set(key, made);
  return made;
}

async function drainEntity(entity: Entity): Promise<void> {
  if (entity.gate.kind === "approved") {
    await Effect.runPromise(Deferred.succeed(entity.gate.preflight, false));
  } else if (entity.gate.kind === "signing") {
    await Effect.runPromise(Deferred.succeed(entity.gate.sign, { ok: false, ref: "" }));
  } else if (entity.gate.kind === "inflight") {
    await Effect.runPromise(Deferred.succeed(entity.gate.broadcast, true));
  }
  entity.gate = { kind: "idle" };
  if (entity.fiber !== undefined) {
    await Effect.runPromise(Fiber.interrupt(entity.fiber));
    entity.fiber = undefined;
  }
}

async function dispatchEvent(key: string, event: Event): Promise<"accepted" | "refused"> {
  const entity = await entityOf(key);

  switch (event.type) {
    case "prepareWallet": {
      if (entity.phase !== "WalletIdle" || event.quoteUntil <= 0) return "refused";
      if (event.intent.intentId === "" || event.intent.commitment === "" || event.intent.account === "" || event.intent.chainId === "") {
        return "refused";
      }
      entity.now = 1;
      entity.chainId = event.intent.chainId;
      if (event.intent.intentMode !== "WalletExecution") {
        const preview = await Effect.runPromise(
          prepareWalletOperationRun(
            event.intent,
            { quotedIntent: event.intent, venueId: "chain", observedAt: 1 },
            event.quoteUntil,
            1,
          ),
        );
        if (preview === undefined) return "refused";
        entity.phase = preview.run.phase;
        entity.intent = preview.run.intent;
        entity.quoteUntil = preview.run.quoteUntil;
        entity.operationRef = preview.run.operationRef;
        return "accepted";
      }
      const opened = await Effect.runPromise(
        entity.wallet.openOperationReview({
          family: event.intent.family,
          chainId: event.intent.chainId,
          backend: "RemoteSigner",
          operation: event.intent.operation,
          intentMode: "WalletExecution",
          account: event.intent.account,
          recipient: "recipient",
          asset: "native",
          atomicUnits: "1",
          quoteExpiresAt: event.quoteUntil,
        }).pipe(
          Effect.provideService(Clock.Clock, entity.clock),
          Effect.catch(() => Effect.succeed(undefined)),
        ),
      );
      if (opened === undefined) return "refused";
      entity.phase = opened.run.phase;
      entity.intent = event.intent;
      entity.quoteUntil = opened.run.quoteUntil;
      entity.operationRef = "";
      entity.realIntentId = opened.run.intent.intentId;
      entity.realCommitment = opened.run.intent.commitment;
      return "accepted";
    }
    case "approveWallet": {
      if (
        entity.phase !== "AwaitingWalletApproval" ||
        event.intentId !== entity.intent.intentId ||
        event.commitment !== entity.intent.commitment ||
        event.wallTime < 0 ||
        event.wallTime > entity.quoteUntil ||
        !event.ownerConfirmed
      ) {
        return "refused";
      }
      entity.now = event.wallTime;
      const onPreflight = Deferred.makeUnsafe<void>();
      const preflight = Deferred.makeUnsafe<boolean>();
      entity.gate = { kind: "approved", onPreflight, preflight };
      entity.fiber = Effect.runFork(
        entity.wallet.decideOperation(entity.realIntentId, {
          decision: "approve",
          intentId: entity.realIntentId,
          commitment: entity.realCommitment,
        }).pipe(
          Effect.provideService(Clock.Clock, entity.clock),
          Effect.catch(() => Effect.void),
        ),
      );
      await Effect.runPromise(Deferred.await(onPreflight));
      entity.phase = "ApprovedWallet";
      return "accepted";
    }
    case "reserveWalletSigning": {
      if (
        entity.phase !== "ApprovedWallet" ||
        entity.intent.intentMode !== "WalletExecution" ||
        event.intentId !== entity.intent.intentId ||
        event.commitment !== entity.intent.commitment ||
        event.wallTime < 0 ||
        event.wallTime > entity.quoteUntil ||
        entity.gate.kind !== "approved"
      ) {
        return "refused";
      }
      entity.now = event.wallTime;
      const { preflight } = entity.gate;
      const onSign = Deferred.makeUnsafe<void>();
      const sign = Deferred.makeUnsafe<{ readonly ok: boolean; readonly ref: string }>();
      entity.gate = { kind: "signing", onSign, sign };
      await Effect.runPromise(Deferred.succeed(preflight, true));
      await Effect.runPromise(Deferred.await(onSign));
      entity.phase = "WalletSigning";
      return "accepted";
    }
    case "dispatchWallet": {
      if (
        entity.phase !== "WalletSigning" ||
        entity.intent.intentMode !== "WalletExecution" ||
        event.intentId !== entity.intent.intentId ||
        event.commitment !== entity.intent.commitment ||
        event.operationRef === "" ||
        event.wallTime < 0 ||
        event.wallTime > entity.quoteUntil ||
        !event.policyAllows ||
        entity.gate.kind !== "signing"
      ) {
        return "refused";
      }
      entity.now = event.wallTime;
      const { sign } = entity.gate;
      const onBroadcast = Deferred.makeUnsafe<void>();
      const broadcast = Deferred.makeUnsafe<boolean>();
      entity.gate = { kind: "inflight", onBroadcast, broadcast };
      await Effect.runPromise(Deferred.succeed(sign, { ok: true, ref: event.operationRef }));
      await Effect.runPromise(Deferred.await(onBroadcast));
      entity.phase = "WalletInFlight";
      entity.operationRef = event.operationRef;
      return "accepted";
    }
    case "declineWallet": {
      if (entity.phase !== "AwaitingWalletApproval" && entity.phase !== "ApprovedWallet") return "refused";
      if (entity.phase === "AwaitingWalletApproval") {
        await Effect.runPromise(
          entity.wallet.decideOperation(entity.realIntentId, { decision: "decline" }).pipe(
            Effect.provideService(Clock.Clock, entity.clock),
            Effect.catch(() => Effect.void),
          ),
        );
      } else {
        await drainEntity(entity);
      }
      entity.phase = "WalletDeclined";
      return "accepted";
    }
    case "markWalletUncertain": {
      if (entity.phase !== "WalletInFlight" || event.operationRef !== entity.operationRef || entity.gate.kind !== "inflight") {
        return "refused";
      }
      const { broadcast } = entity.gate;
      entity.gate = { kind: "idle" };
      await Effect.runPromise(Deferred.succeed(broadcast, false));
      if (entity.fiber !== undefined) {
        await Effect.runPromise(Fiber.await(entity.fiber));
        entity.fiber = undefined;
      }
      entity.phase = "WalletUncertain";
      return "accepted";
    }
    case "settleWallet": {
      if (
        (entity.phase !== "WalletInFlight" && entity.phase !== "WalletUncertain") ||
        event.operationRef !== entity.operationRef ||
        event.chainId !== entity.intent.chainId ||
        event.commitment !== entity.intent.commitment ||
        !event.receiptFinal
      ) {
        return "refused";
      }
      if (entity.gate.kind === "inflight") {
        const { broadcast } = entity.gate;
        entity.gate = { kind: "idle" };
        await Effect.runPromise(Deferred.succeed(broadcast, true));
        if (entity.fiber !== undefined) {
          await Effect.runPromise(Fiber.await(entity.fiber));
          entity.fiber = undefined;
        }
      }
      entity.phase = "WalletFinal";
      return "accepted";
    }
  }
}

export const driver: Driver<ObservedRun> & { [Symbol.asyncDispose](): Promise<void> } = {
  async reset() {
    for (const entity of entities.values()) {
      await drainEntity(entity);
      await rm(entity.dir, { recursive: true, force: true });
    }
    entities.clear();
  },
  dispatch: (key, event) => dispatchEvent(key, event),
  observe: async (key) => {
    const entity = await entityOf(key);
    return {
      phase: entity.phase,
      intent: entity.intent,
      quoteUntil: entity.quoteUntil,
      operationRef: entity.operationRef,
    };
  },
  async [Symbol.asyncDispose]() {
    for (const entity of entities.values()) await drainEntity(entity);
    entities.clear();
    const root = scratchRoot;
    scratchRoot = undefined;
    if (root !== undefined) await rm(root, { recursive: true, force: true });
  },
};

export const options: Options<ObservedRun> = {
  keys: ["run-a"],
  view: (state: WalletRun): ObservedRun => ({
    phase: state.phase,
    intent: state.intent,
    quoteUntil: state.quoteUntil,
    operationRef: state.operationRef,
  }),
};
