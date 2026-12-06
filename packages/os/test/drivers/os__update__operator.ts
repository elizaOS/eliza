// spec/os/update/operator.md, "Story: Update a device by cable"; spec/os/update/operator.md, "Story: Get back if the update fails"
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Exit } from "effect";
import type { Driver, Options } from "../../gen/os__update__operator.conformance.ts";
import type { Event, OperatorJournal } from "../../gen/os__update__operator.ts";
import { openOperatorMachine, type JournalBinding, type OperatorJournalStore } from "../../src/image/ota-journal.vibe";

const DIGEST = "a".repeat(64);
const roots = new Map<string, string>();

function journalFile(key: string): string {
  const existing = roots.get(key);
  if (existing !== undefined) return path.join(existing, "journal.json");
  const made = mkdtempSync(path.join(tmpdir(), "eliza-os-ota-operator-"));
  roots.set(key, made);
  return path.join(made, "journal.json");
}

function bindingFor(key: string): JournalBinding {
  return { serial: key, channel: DIGEST, installedRecord: DIGEST, candidateRecord: DIGEST, ota: DIGEST };
}

const opened = (key: string) =>
  openOperatorMachine(journalFile(key), bindingFor(key)).pipe(Effect.provide(NodeServices.layer));

async function settle(key: string, step: (store: OperatorJournalStore) => Effect.Effect<OperatorJournal, { readonly _tag: string }>): Promise<"accepted" | "refused"> {
  const exit = await Effect.runPromiseExit(Effect.flatMap(opened(key), step));
  if (Exit.isSuccess(exit)) return "accepted";
  const tags = exit.cause.reasons.flatMap((reason) =>
    reason._tag === "Fail" && typeof reason.error === "object" && reason.error !== null && "_tag" in reason.error && typeof reason.error._tag === "string"
      ? [reason.error._tag]
      : [],
  );
  if (tags.includes("Rejected") || tags.includes("NotAnEvent")) return "refused";
  throw new Error(`the operator journal store failed: ${String(exit.cause)}`);
}

function reset(): void {
  for (const root of roots.values()) rmSync(root, { recursive: true, force: true });
  roots.clear();
}

export const driver: Driver & AsyncDisposable = {
  reset,
  dispatch: (key, event: Event) => settle(key, (store) => store.machine.send(event)),
  receive: (key, raw) => settle(key, (store) => store.machine.receive(raw)),
  observe: (key) => Effect.runPromise(Effect.flatMap(opened(key), (store) => store.machine.get())),
  [Symbol.asyncDispose]: () => Effect.runPromise(Effect.sync(reset)),
};

export const options: Options = { keys: ["device-a", "device-b"] };
