// spec/agent/deviceActions/execution.md, "Story: Approve a device operation on the screen that reviewed it"; spec/agent/deviceActions/execution.md, "Story: Preserve a device result when the screen retires"
import { Cause, Effect, Exit } from "effect";
import type { Driver, Options } from "../../gen/agent__deviceActions__execution.conformance.ts";
import type { DeviceAttempt, DeviceEffect, Event, JournalAnswer } from "../../gen/agent__deviceActions__execution.ts";
import { openAttempt, reserve, type AttemptBinding, type DeviceJournal, type JournalEntry, type JournaledAttempt, type JournalIdentity } from "../../src/client/device-execution.vibe";

const identity: JournalIdentity = { ownerId: "owner-1", agentId: "agent-1", origin: "http://127.0.0.1", installationId: "agent-1", enrollmentId: "enrollment-1" };
const operation = JSON.stringify({ type: "calendar.create.v1", title: "Dentist" });

const entries = new Map<string, JournalEntry>();
const attempts = new Map<string, JournaledAttempt>();
const outputs = new Map<string, DeviceEffect[]>();

const store: DeviceJournal = {
  get: (proposalId) => Promise.resolve(entries.get(proposalId)),
  edit: (proposalId, expectedRevision, next) => {
    const current = entries.get(proposalId);
    if ((current === undefined ? 0 : current.revision) !== expectedRevision) return Promise.resolve(false);
    entries.set(proposalId, next);
    return Promise.resolve(true);
  },
  list: () => Promise.resolve([...entries.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, entry]) => entry)),
};

const bindingFor = (key: string): AttemptBinding => ({ proposalId: `proposal-${key}`, digest: `digest-${key}`, operationId: "op1", operation });

async function attemptFor(key: string): Promise<JournaledAttempt> {
  const found = attempts.get(key);
  if (found !== undefined) return found;
  const made = await Effect.runPromise(openAttempt(store, identity, bindingFor(key)));
  attempts.set(key, made);
  return made;
}

function seed(key: string, answer: JournalAnswer): void {
  const binding = bindingFor(key);
  if (answer === "NewEntry") {
    entries.delete(binding.proposalId);
    return;
  }
  const earlier: DeviceAttempt = { phase: { tag: "Reserved" }, operationId: binding.operationId, attemptId: 0, authority: "Approval", retired: false, calls: 0, uploads: 0 };
  const owner = answer === "UnclaimedReservation" ? identity.ownerId : "another-owner";
  entries.set(binding.proposalId, { ...binding, ...identity, ownerId: owner, revision: 3, attempt: earlier, evidence: {}, acknowledged: false });
}

async function outcome(work: Effect.Effect<{ readonly out: DeviceEffect[] } | undefined, unknown>, key: string): Promise<"accepted" | "refused"> {
  const done = await Effect.runPromiseExit(work);
  if (Exit.isSuccess(done)) {
    if (done.value === undefined) return "refused";
    outputs.set(key, done.value.out);
    return "accepted";
  }
  const error = Cause.squash(done.cause);
  if (typeof error === "object" && error !== null && "_tag" in error && error._tag === "Rejected") return "refused";
  throw error;
}

async function send(key: string, event: Event): Promise<"accepted" | "refused"> {
  const attempt = await attemptFor(key);
  outputs.set(key, []);
  if (event.type === "reserve" && !attempt.slot.written && event.operationId === attempt.slot.binding.operationId) {
    seed(key, event.journal);
    return await outcome(reserve(attempt, event.check), key);
  }
  return await outcome(attempt.machine.send(event), key);
}

async function observe(key: string): Promise<DeviceAttempt> {
  const attempt = await attemptFor(key);
  return await Effect.runPromise(attempt.machine.get());
}

export const driver: Driver = {
  reset() {
    entries.clear();
    attempts.clear();
    outputs.clear();
  },
  dispatch: (key, event) => send(key, event),
  observe,
  observeOutput: (key) => outputs.get(key) ?? [],
};

export const options: Options = { keys: ["a", "b"] };
