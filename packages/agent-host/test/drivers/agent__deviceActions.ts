// spec/agent/deviceActions/index.md, "Story: Enroll my device and revoke it"; spec/agent/deviceActions/index.md, "Story: Approve a device request once and learn exactly what happened"; spec/agent/deviceActions/index.md, "Story: Complete the original request with the result I shared"
import { randomUUID } from "node:crypto";
import { Clock, Effect } from "effect";
import type { DeviceOperationReceipt } from "@elizaos/agent";
import type { IDatabaseAdapter, UUID } from "@elizaos/core";
import type { Driver, Options } from "../../gen/agent__deviceActions.conformance.ts";
import type { DeviceRequest, Event, ReceiptOutcome } from "../../gen/agent__deviceActions.ts";
import type { SessionOwner } from "../../gen/core__sessions.ts";
import type { Sender } from "../../gen/_machine.ts";
import {
  changeEnrollment, commitReadCompletion, deviceReviewRows, enrollment, offerRequest, openRequest, recordRequestClaim, recordRequestDecision, recordRequestReceipt, recordRequestReview, requestSnapshot, retireRequest,
  type RequestTerms,
} from "../../src/device-actions/store.vibe";
import { openDeviceStorage } from "../../src/storage/index.vibe";
import { scratchDirectory, type Scratch } from "../support/scratch.ts";
import { tracedOwner } from "../support/traced-owner.auth.ts";

interface Sql {
  query<R>(text: string, params?: unknown[]): Promise<{ rows: R[] }>;
}

interface ClaimRef {
  readonly modelAttemptId: number;
  readonly wireAttemptId: UUID;
}

const wallClock = Date.now;
const wrongAttemptId = "00000000-0000-0000-0000-000000000000";

const terms: RequestTerms = {
  operation: { type: "calendar.create.v1", title: "Dentist" },
  binding: "NoBinding",
  boundProfile: { tag: "NoRevisionRead" },
  need: { required: ["CalendarCreateV1"], oneOf: [] },
};

const receipts: Readonly<Record<ReceiptOutcome, DeviceOperationReceipt>> = {
  ReportedApplied: { outcome: "applied", operationId: "op-1" },
  ReportedNothingRan: { outcome: "failed", code: "not_dispatched" },
  ReportedUnknown: { outcome: "unknown" },
};

let opened: { readonly scratch: Scratch; readonly adapter: IDatabaseAdapter } | undefined;
let clockActive = false;
let now = 0;
let activeProposalId: string | undefined;
let claimBinding: ClaimRef | undefined;

Date.now = () => (clockActive ? now : wallClock());

const clock: Clock.Clock = {
  currentTimeMillisUnsafe: () => now,
  currentTimeMillis: Effect.sync(() => now),
  currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
  currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
  monotonicTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
  monotonicTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
  sleep: () => Effect.void,
};

async function withClock<A>(work: () => Promise<A>): Promise<A> {
  clockActive = true;
  try {
    return await work();
  } finally {
    clockActive = false;
  }
}

function run<A, E>(work: Effect.Effect<A, E>): Promise<A> {
  return withClock(() => Effect.runPromise(Effect.provideService(work, Clock.Clock, clock)));
}

async function store(): Promise<IDatabaseAdapter> {
  if (opened === undefined) {
    const scratch = await scratchDirectory("device-actions-driver");
    const { adapter } = await openDeviceStorage({
      stateDirectory: scratch.file("memory"),
      persistMemory: false,
      account: null,
      embeddingDimensions: 0,
    });
    opened = { scratch, adapter };
  }
  return opened.adapter;
}

function asOwner(raw: unknown): SessionOwner {
  if (typeof raw !== "object" || raw === null) throw new TypeError("Missing device request sender");
  if (!("agentId" in raw) || !("actorId" in raw) || !("connector" in raw)) throw new TypeError("Invalid device request sender");
  if (typeof raw.agentId !== "string" || typeof raw.actorId !== "string" || typeof raw.connector !== "string") {
    throw new TypeError("Invalid device request sender fields");
  }
  return { agentId: raw.agentId, actorId: raw.actorId, connector: raw.connector };
}

function sameOwner(a: SessionOwner, b: SessionOwner): boolean {
  return a.agentId === b.agentId && a.actorId === b.actorId && a.connector === b.connector;
}

async function currentState(adapter: IDatabaseAdapter): Promise<DeviceRequest> {
  if (activeProposalId !== undefined) {
    const row = await run(requestSnapshot(adapter, activeProposalId));
    if (row === undefined) throw new Error(`Stored device request ${activeProposalId} is missing`);
    return row.state;
  }
  return await run(enrollment(adapter));
}

async function sendToOpenRequest(
  adapter: IDatabaseAdapter,
  event: Exclude<Event, Extract<Event, { type: "receipt" | "claim" | "decide" }>>,
  by: Sender<SessionOwner>,
): Promise<"accepted" | "refused"> {
  if (activeProposalId === undefined) return "refused";
  const record = await run(openRequest(adapter, activeProposalId));
  if (record === undefined) return "refused";
  return await run(record.machine.send(event, by).pipe(
    Effect.as("accepted" as const),
    Effect.catchTag("Rejected", () => Effect.succeed("refused" as const)),
  ));
}

async function send(event: Event, by: Sender<SessionOwner>): Promise<"accepted" | "refused"> {
  const adapter = await store();
  switch (event.type) {
    case "registerDevice": {
      if (activeProposalId !== undefined) {
        const current = await currentState(adapter);
        if (current.enrollment.tag === "Revoked") {
          return await sendToOpenRequest(adapter, event, by);
        }
      }
      return await run(changeEnrollment(adapter, event, by).pipe(
        Effect.as("accepted" as const),
        Effect.catchTag("Rejected", () => Effect.succeed("refused" as const)),
      ));
    }
    case "revokeEnrollment":
      return await run(changeEnrollment(adapter, event, by).pipe(
        Effect.as("accepted" as const),
        Effect.catchTag("Rejected", () => Effect.succeed("refused" as const)),
      ));
    case "offer": {
      if (activeProposalId !== undefined && event.proposalId !== activeProposalId) {
        return await sendToOpenRequest(adapter, event, by);
      }
      return await run(offerRequest(adapter, event, by, terms).pipe(
        Effect.map(() => {
          activeProposalId = event.proposalId;
          return "accepted" as const;
        }),
        Effect.catchTags({
          Rejected: () => Effect.succeed("refused" as const),
          ProposalIdTaken: () => Effect.succeed("refused" as const),
        }),
      ));
    }
    case "decide": {
      const result = await run(recordRequestDecision(adapter, {
        proposalId: activeProposalId ?? "__none__",
        digest: event.digest,
        by,
        approved: event.approved,
      }));
      return result.kind === "decided" ? "accepted" : "refused";
    }
    case "elapse": {
      if (event.elapsed < 0) return "refused";
      now += event.elapsed;
      return "accepted";
    }
    case "expire": {
      if (activeProposalId === undefined) return "refused";
      const before = await currentState(adapter);
      await run(deviceReviewRows(adapter, before.session.owner, "agenda-and-workflow"));
      const after = await currentState(adapter);
      return before.phase.tag !== "Expired" && after.phase.tag === "Expired" ? "accepted" : "refused";
    }
    case "endTurn": {
      if (activeProposalId === undefined) return "refused";
      const before = await currentState(adapter);
      if ((before.phase.tag === "Offered" || before.phase.tag === "Approved") && before.session.now < before.session.expiresAt) {
        await run(retireRequest(adapter, { proposalId: activeProposalId, by: before.session.owner, digest: before.digest }));
        const after = await currentState(adapter);
        return after.phase.tag === "Retired" ? "accepted" : "refused";
      }
      return await sendToOpenRequest(adapter, event, by);
    }
    case "claim": {
      const result = await run(recordRequestClaim(adapter, {
        proposalId: activeProposalId ?? "__none__",
        digest: event.digest,
        by,
      }));
      if (result.kind !== "claimed") return "refused";
      claimBinding = result.binding;
      return "accepted";
    }
    case "receipt": {
      const result = await run(recordRequestReceipt(adapter, {
        proposalId: activeProposalId ?? "__none__",
        by,
        event,
        providerReceipt: receipts[event.reportedOutcome],
      }));
      return result.kind === "recorded" ? "accepted" : "refused";
    }
    case "reconcile": {
      const attemptId = claimBinding !== undefined && event.attemptId === claimBinding.modelAttemptId
        ? claimBinding.wireAttemptId
        : wrongAttemptId;
      const result = await run(recordRequestReview(adapter, {
        proposalId: activeProposalId ?? "__none__",
        digest: event.digest,
        by,
        attemptId,
        review: event.review,
      }));
      return result.kind === "reviewed" ? "accepted" : "refused";
    }
    case "deliverCompletion": {
      if (activeProposalId === undefined) return "refused";
      const before = await currentState(adapter);
      if (
        before.enrollment.tag === "Enrolled" &&
        sameOwner(before.enrollment.owner, by) &&
        before.phase.tag === "Receipted" &&
        before.phase.reported === "ReportedApplied"
      ) {
        const hint = {
          proposalId: before.proposalId,
          digest: before.digest,
          attemptId: before.session.currentClaim,
          requestId: before.origin.requestId,
          conversationId: before.origin.conversationId,
          inReplyTo: before.origin.inReplyTo,
        };
        const delivered = await withClock(() => adapter.transaction((tx) => commitReadCompletion(tx, {
          adapter,
          messageId: randomUUID(),
          hint,
          by,
        })));
        return delivered ? "accepted" : "refused";
      }
      return await sendToOpenRequest(adapter, event, by);
    }
    case "claimCompletion":
    case "prepareCompletion":
    case "failCompletion":
    case "cancelCompletion":
      return await sendToOpenRequest(adapter, event, by);
    default: {
      const unreachable: never = event;
      return unreachable;
    }
  }
}

export const driver: Driver<DeviceRequest> & { [Symbol.asyncDispose](): Promise<void> } = {
  async reset() {
    const adapter = await store();
    await adapter.transaction(async (tx) => {
      const db = (await tx.getConnection()) as Sql;
      await db.query("DELETE FROM device_requests");
      await db.query("DELETE FROM device_enrollment");
    });
    now = 0;
    activeProposalId = undefined;
    claimBinding = undefined;
  },
  dispatch: (_key, event, by) => send(event, tracedOwner(asOwner(by))),
  observe: async () => await currentState(await store()),
  async [Symbol.asyncDispose]() {
    clockActive = false;
    Date.now = wallClock;
    activeProposalId = undefined;
    claimBinding = undefined;
    const held = opened;
    opened = undefined;
    if (held === undefined) return;
    await held.adapter.close();
    await held.scratch.remove();
  },
};

export const options: Options<DeviceRequest> = {
  keys: ["device"],
};
