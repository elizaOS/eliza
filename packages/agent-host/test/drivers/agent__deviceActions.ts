// spec/agent/deviceActions/index.md, "Story: Enroll my device and revoke it"; spec/agent/deviceActions/index.md, "Story: Approve a device request once and learn exactly what happened"; spec/agent/deviceActions/index.md, "Story: Complete the original request with the result I shared"
import { Cause, Clock, Effect, Exit, Option } from "effect";
import type { IDatabaseAdapter } from "@elizaos/core";
import type { DeviceOperationReceipt } from "@elizaos/agent";
import type { Driver, Options } from "../../gen/agent__deviceActions.conformance.ts";
import type { DeviceRequest, Event } from "../../gen/agent__deviceActions.ts";
import type { SessionOwner } from "../../gen/core__sessions.ts";
import {
  changeEnrollment, enrollment, offerRequest, openRequest, recordRequestClaim, recordRequestDecision, recordRequestReceipt, recordRequestReview, requestSnapshot,
  type RequestEvent, type RequestTerms,
} from "../../src/device-actions/store.vibe";
import { openDeviceStorage } from "../../src/storage/index.vibe";
import { scratchDirectory, type Scratch } from "../support/scratch.ts";

interface Sql {
  query<R>(text: string, params?: unknown[]): Promise<{ rows: R[] }>;
}

const realDateNow = Date.now;
let now = 0;
Date.now = () => now;

const clock: Clock.Clock = {
  currentTimeMillisUnsafe: () => now,
  currentTimeMillis: Effect.sync(() => now),
  currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
  currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
  monotonicTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
  monotonicTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
  sleep: () => Effect.void,
};

const terms: RequestTerms = {
  operation: { type: "calendar.create.v1", title: "Conformance" },
  binding: "NoBinding",
  boundProfile: { tag: "NoRevisionRead" },
  need: { required: [], oneOf: [] },
};

let opened: { readonly scratch: Scratch; readonly adapter: IDatabaseAdapter } | undefined;
let proposalId: string | undefined;
const claims = new Map<number, string>();

const run = <A, E>(work: Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromise(Effect.provideService(work, Clock.Clock, clock));

async function runOutcome<A, E>(work: Effect.Effect<A, E>, refusals: ReadonlyArray<string>): Promise<{ readonly ok: true; readonly value: A } | { readonly ok: false }> {
  const exit = await Effect.runPromiseExit(Effect.provideService(work, Clock.Clock, clock));
  if (Exit.isSuccess(exit)) return { ok: true, value: exit.value };
  const err = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
  const tag = typeof err === "object" && err !== null && "_tag" in err ? String(err._tag) : "";
  if (refusals.includes(tag)) return { ok: false };
  throw new Error(`device actions store failed with ${tag || Cause.pretty(exit.cause)}`, { cause: err });
}

async function store(): Promise<IDatabaseAdapter> {
  if (opened === undefined) {
    const scratch = await scratchDirectory("device-actions-driver");
    const { adapter } = await openDeviceStorage({ stateDirectory: scratch.file("memory"), persistMemory: false, account: null, embeddingDimensions: 0 });
    opened = { scratch, adapter };
  }
  return opened.adapter;
}

function receiptFor(outcome: Extract<Event, { type: "receipt" }>["reportedOutcome"]): DeviceOperationReceipt {
  switch (outcome) {
    case "ReportedApplied": return { outcome: "applied", result: { ok: true } };
    case "ReportedUnknown": return { outcome: "unknown" };
    case "ReportedNothingRan": return { outcome: "failed" };
    default: {
      const unreachable: never = outcome;
      return unreachable;
    }
  }
}

async function sendRequest(adapter: IDatabaseAdapter, id: string, event: RequestEvent, by: SessionOwner): Promise<"accepted" | "refused"> {
  const record = await run(openRequest(adapter, id));
  if (record === undefined) return "refused";
  const res = await runOutcome(record.machine.send(event, by), ["Rejected"]);
  return res.ok ? "accepted" : "refused";
}

async function dispatch(_key: string, event: Event, sender?: unknown): Promise<"accepted" | "refused"> {
  const adapter = await store();
  const by = sender as SessionOwner;
  if (proposalId === undefined) {
    switch (event.type) {
      case "registerDevice":
      case "revokeEnrollment": {
        const res = await runOutcome(changeEnrollment(adapter, event, by), ["Rejected"]);
        return res.ok ? "accepted" : "refused";
      }
      case "offer": {
        const res = await runOutcome(offerRequest(adapter, event, by, terms), ["Rejected", "ProposalIdTaken"]);
        if (!res.ok) return "refused";
        proposalId = event.proposalId;
        return "accepted";
      }
      case "elapse": {
        if (event.elapsed < 0) return "refused";
        now += event.elapsed;
        return "accepted";
      }
      default:
        return "refused";
    }
  }
  const id = proposalId;
  switch (event.type) {
    case "decide": {
      const res = await run(recordRequestDecision(adapter, { proposalId: id, digest: event.digest, by, approved: event.approved }));
      return res.kind === "decided" ? "accepted" : "refused";
    }
    case "claim": {
      const res = await run(recordRequestClaim(adapter, { proposalId: id, digest: event.digest, by }));
      if (res.kind !== "claimed") return "refused";
      claims.set(res.binding.modelAttemptId, res.binding.wireAttemptId);
      return "accepted";
    }
    case "receipt": {
      const res = await run(recordRequestReceipt(adapter, { proposalId: id, by, event, providerReceipt: receiptFor(event.reportedOutcome) }));
      return res.kind === "recorded" ? "accepted" : "refused";
    }
    case "reconcile": {
      const attemptId = claims.get(event.attemptId) ?? "00000000-0000-4000-8000-000000000000";
      const res = await run(recordRequestReview(adapter, { proposalId: id, digest: event.digest, by, attemptId, review: event.review }));
      return res.kind === "reviewed" ? "accepted" : "refused";
    }
    case "elapse": {
      const verdict = await sendRequest(adapter, id, event, by);
      if (verdict === "accepted") now += event.elapsed;
      return verdict;
    }
    case "registerDevice":
    case "revokeEnrollment":
    case "offer":
    case "expire":
    case "endTurn":
    case "claimCompletion":
    case "prepareCompletion":
    case "deliverCompletion":
    case "failCompletion":
    case "cancelCompletion":
      return sendRequest(adapter, id, event, by);
    default: {
      const unreachable: never = event;
      return unreachable;
    }
  }
}

async function observe(): Promise<DeviceRequest> {
  const adapter = await store();
  if (proposalId !== undefined) {
    const row = await run(requestSnapshot(adapter, proposalId));
    if (row !== undefined) return row.state;
  }
  return run(enrollment(adapter));
}

export const driver: Driver & AsyncDisposable = {
  async reset() {
    now = 0;
    proposalId = undefined;
    claims.clear();
    const adapter = await store();
    await adapter.transaction(async (tx) => {
      const sql = (await tx.getConnection()) as Sql;
      await sql.query("TRUNCATE device_enrollment, device_requests");
    });
  },
  dispatch,
  observe,
  async [Symbol.asyncDispose]() {
    Date.now = realDateNow;
    if (opened !== undefined) {
      await opened.adapter.close();
      await opened.scratch.remove();
      opened = undefined;
    }
  },
};

export const options: Options = { keys: ["device"], walks: 20, steps: 25 };
