// spec/os/agentService/lifecycle.md, "A stop before the spawn spawns nothing, and a stop of a live child waits for its exit"; spec/os/agentService/lifecycle.md, "A failed agent's notice is on the alerts channel with the failure words, and a starting, running or stopping agent's on the status channel"; spec/os/agentService/lifecycle.md, "A hold is taken only with no child, blocks every start and is released only for its target or an ended attempt"; spec/os/agentService/health.md, "The delay before restart attempt n is 1, 2, 4, 8, 16, 32 s and then 60 s"; spec/agent/host/launch.md, "Each boot failure has one exit code, and every code outside the table is a crash"
import { createHash } from "node:crypto";
import type { Driver } from "../../gen/_conformance.ts";
import type { Options } from "../../gen/os__agentService__lifecycle.conformance.ts";
import type { AfterExit, AgentService, Child, Event, FailureCause, NoticeChannel, Review, ServiceEffect, ServicePhase, UpdateHold } from "../../gen/os__agentService__lifecycle.ts";
import { answerDriverLines, jvmDriver } from "./jvm-adapter.ts";

const KEY = "device";

interface AccountWire {
  readonly userId: string;
  readonly organizationId: string;
}

interface WatchWire {
  readonly strikes: number;
  readonly busyTicks: number;
  readonly refusals: number;
}

interface TokenWire {
  readonly epoch: number;
  readonly nonce: string;
}

type AdapterPhase =
  | { readonly tag: "Stopped" | "Running" | "Stopping" }
  | { readonly tag: "Starting"; readonly stage: "Checking" | "Spawned" }
  | { readonly tag: "Failed"; readonly cause: FailureCause };

type AdapterAfterExit =
  | { readonly tag: "Stop" | "Start" | "Restart" }
  | { readonly tag: "Fail"; readonly cause: FailureCause };

type AdapterHold =
  | { readonly tag: "NotHeld" }
  | { readonly tag: "Held" | "Unconfirmed"; readonly targetCode: number; readonly targetDigest: string };

type AdapterRecovery =
  | { readonly tag: "NoReview" }
  | { readonly tag: "Reviewing" | "Archiving"; readonly token: TokenWire };

interface AdapterState {
  readonly phase: AdapterPhase;
  readonly notice: NoticeChannel;
  readonly epoch: number;
  readonly attempt: number;
  readonly child: boolean;
  readonly staleEpoch: number;
  readonly readyEpoch: number;
  readonly credentialHeld: boolean;
  readonly credentialVersion: number;
  readonly delivered: number;
  readonly account: string | null;
  readonly activeAccount: AccountWire;
  readonly launchedAccount: AccountWire;
  readonly watch: WatchWire;
  readonly afterExit: AdapterAfterExit;
  readonly hold: AdapterHold;
  readonly recovery: AdapterRecovery;
  readonly tokens: number;
  readonly epochUnconfirmed: boolean;
  readonly channelLast: number;
}

function expectedDigest(code: number): string {
  return createHash("sha256").update(`artifact:${code}`).digest("hex");
}

function mappedAfterExit(afterExit: AdapterAfterExit): AfterExit {
  switch (afterExit.tag) {
    case "Stop": return "ToStopped";
    case "Start": return "ToStart";
    case "Restart": return "ToRestart";
    case "Fail":
      if (afterExit.cause === "Credential") return "ToCredentialFailure";
      if (afterExit.cause === "Runtime") return "ToRuntimeFailure";
      throw new Error(`Unexpected Fail afterExit cause ${afterExit.cause}`);
    default: {
      const unreachable: never = afterExit;
      return unreachable;
    }
  }
}

function mappedPhase(state: AdapterState): ServicePhase {
  switch (state.phase.tag) {
    case "Stopped": return { tag: "Stopped" };
    case "Starting": return { tag: "Starting", step: state.phase.stage };
    case "Running": return { tag: "Running" };
    case "Stopping": return { tag: "Stopping", onExit: mappedAfterExit(state.afterExit) };
    case "Failed": return { tag: "Failed", cause: state.phase.cause };
    default: {
      const unreachable: never = state.phase;
      return unreachable;
    }
  }
}

function mappedChild(state: AdapterState): Child {
  if (state.staleEpoch !== 0) return { tag: "Stale", staleEpoch: state.staleEpoch };
  if (state.phase.tag === "Running" || state.phase.tag === "Stopping"
    || (state.phase.tag === "Starting" && state.phase.stage === "Spawned"))
    return { tag: "Owned", ownedEpoch: state.epoch };
  return { tag: "NoChild" };
}

function mappedHold(hold: AdapterHold): UpdateHold {
  if (hold.tag === "NotHeld") return { tag: "NotHeld" };
  if (hold.targetDigest !== expectedDigest(hold.targetCode)) throw new Error("Persisted hold digest mismatch");
  return hold.tag === "Unconfirmed"
    ? { tag: "UnconfirmedHold", pendingTarget: hold.targetCode }
    : { tag: "HeldFor", target: hold.targetCode };
}

function mappedReview(recovery: AdapterRecovery): Review {
  if (recovery.tag === "NoReview") return { tag: "NoReview" };
  const token = Number(recovery.token.nonce);
  if (!Number.isSafeInteger(token) || token < 1) throw new Error("Invalid native recovery review token");
  return recovery.tag === "Archiving"
    ? { tag: "Archiving", token, reviewEpoch: recovery.token.epoch }
    : { tag: "Reviewed", token, reviewEpoch: recovery.token.epoch };
}

function mappedNotice(phase: ServicePhase): NoticeChannel {
  return phase.tag === "Stopped" ? "NoNotice" : phase.tag === "Failed" ? "AlertsChannel" : "StatusChannel";
}

function specState(state: AdapterState): AgentService {
  const phase = mappedPhase(state);
  if (state.notice !== mappedNotice(phase)) throw new Error(`Native notice ${state.notice} disagrees with phase ${phase.tag}`);
  return {
    phase,
    epoch: state.epoch,
    attempt: state.attempt,
    child: mappedChild(state),
    readyEpoch: state.readyEpoch,
    key: state.credentialHeld
      ? { tag: "Key", version: state.credentialVersion, account: state.activeAccount }
      : { tag: "NoKey" },
    newestVersion: state.credentialVersion,
    delivered: state.delivered,
    launched: state.launchedAccount,
    watch: state.watch,
    review: mappedReview(state.recovery),
    tokens: state.tokens,
    hold: mappedHold(state.hold),
    epochUnconfirmed: state.epochUnconfirmed,
    channelLast: state.channelLast,
  };
}

function nativeEffects(output: unknown, state: AdapterState): ServiceEffect[] {
  if (!Array.isArray(output)) throw new Error("The native lifecycle adapter did not return an effect list");
  const mapped: ServiceEffect[] = [];
  for (const value of output) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid native lifecycle effect");
    const { tag, epoch, delayMs, account, version, token } = value as Record<string, unknown>;
    if (tag === "RecoveryReview") continue;
    if (tag === "Kill") {
      if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch !== state.epoch || state.child !== true)
        throw new Error("Native kill does not own the observed launch");
      mapped.push({ tag: "KillChild" });
      continue;
    }
    if (tag === "Check") {
      if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 1
        || typeof delayMs !== "number" || !Number.isSafeInteger(delayMs) || delayMs < 0
        || (typeof account !== "string" && account !== null) || account !== state.account)
        throw new Error("Invalid native lifecycle check effect");
      mapped.push({ tag: "BeginCheck", epoch, delayMs });
      continue;
    }
    if (tag === "PushCredential") {
      if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 1
        || typeof version !== "number" || !Number.isSafeInteger(version) || version < 1)
        throw new Error("Invalid native lifecycle push credential effect");
      mapped.push({ tag: "PushCredential", pushEpoch: epoch, version });
      continue;
    }
    if (tag === "Archive") {
      if (token === null || typeof token !== "object" || Array.isArray(token))
        throw new Error("Invalid native lifecycle archive effect token");
      const { epoch: archiveEpoch, nonce } = token as Record<string, unknown>;
      const parsedToken = typeof nonce === "string" ? Number(nonce) : Number.NaN;
      if (typeof archiveEpoch !== "number" || !Number.isSafeInteger(archiveEpoch) || archiveEpoch < 1
        || !Number.isSafeInteger(parsedToken) || parsedToken < 1)
        throw new Error("Invalid native lifecycle archive effect");
      mapped.push({ tag: "ArchiveData", token: parsedToken, archiveEpoch });
      continue;
    }
    throw new Error(`Unsupported native lifecycle effect ${JSON.stringify(tag)}`);
  }
  return mapped;
}

const adapter = jvmDriver<Event, AdapterState>("ai.eliza.os.agent.LifecycleAdapter", {
  receives: true,
  recreateAfter: (event) => typeof event === "object" && event !== null && "type" in event
    && (event.type === "processRestarted" || event.type === "processRestartedWithReservedEpoch"),
});

export const driver: Driver<Event, AgentService> & AsyncDisposable = {
  ...adapter,
  observe: async (key) => specState(await adapter.observe(key)),
  observeOutput: async (key) => nativeEffects(await adapter.observeOutput?.(key), await adapter.observe(key)),
};

export const options: Options = { keys: [KEY] };

if (import.meta.main) await answerDriverLines(driver, KEY, (key) => driver.observeOutput?.(key));
